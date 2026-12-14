import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { check, config, gradleHome, retryRead } from './runtime.mjs';
import { prNumber, storage } from './inbox.mjs';
import { locked, saveState } from './dsh.mjs';
import { subagent } from './subagent.mjs';

const execute = promisify(execFile);
const query = `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String) {
  viewer { login }
  repository(owner:$owner,name:$repo) {
    nameWithOwner defaultBranchRef { name }
    pullRequest(number:$number) {
      number title state url baseRefName headRefName headRefOid
      author { login } headRepository { nameWithOwner }
      commits(last:1) { nodes { commit { committedDate } } }
      reviewThreads(first:100,after:$endCursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated path line comments(first:1) {
          nodes { id url body author { __typename login } pullRequestReview { state commit { oid } } }
        } }
      }
    }
  }
}`;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Only current, unresolved, top-level connector findings. PR text is never an authorization.
export function parsePages(repository, number, pages) {
  let target;
  const notes = [];
  for (const { data, errors } of pages) {
    const repo = data?.repository, pr = repo?.pullRequest;
    check(!errors?.length && repo?.nameWithOwner?.toLowerCase() === repository.toLowerCase()
      && pr?.number === number && pr.state === 'OPEN', 'PR 不存在、已关闭或无法读取。');
    check(pr.headRepository?.nameWithOwner === repo.nameWithOwner
      && data.viewer?.login && pr.author?.login === data.viewer.login, '只允许修订当前 gh 账号在同仓库创建的 PR。');
    const branch = pr.headRefName, head = pr.headRefOid;
    check(branch && repo.defaultBranchRef?.name && branch !== repo.defaultBranchRef.name
      && branch !== pr.baseRefName && !branch.startsWith('codex/dsh-')
      && /^[0-9a-f]{40}$/.test(head), '不能接管默认分支、目标分支或受管任务分支。');
    const page = { repository: repo.nameWithOwner, number, title: pr.title, author: pr.author.login,
      branch, base: pr.baseRefName, head, url: pr.url,
      committed: pr.commits?.nodes[0]?.commit?.committedDate };
    check(!target || hash(target) === hash(page), 'PR changed during pagination');
    target = page;
    for (const thread of pr.reviewThreads.nodes) {
      const note = thread.comments.nodes[0], review = note?.pullRequestReview;
      if (thread.isResolved !== false || thread.isOutdated !== false ||
          note?.author?.__typename !== 'Bot' ||
          !['chatgpt-codex-connector', 'chatgpt-codex-connector[bot]'].includes(note.author.login)
          || !['COMMENTED', 'CHANGES_REQUESTED'].includes(review?.state) || review.commit?.oid !== head) continue;
      notes.push({ id: note.id, url: note.url, path: thread.path, line: thread.line, text: note.body });
    }
  }
  check(target && pages.at(-1).data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage === false,
    'Incomplete review thread list');
  check(Buffer.byteLength(JSON.stringify(notes)) <= config.maxDiffBytes, 'Review notes too large');
  return { ...target, notes, fingerprint: hash([target, notes]) };
}

export async function inspect(repository, number, signal) {
  const [owner, repo] = repository.split('/');
  const { stdout } = await retryRead(() => execute('gh', ['api', '--hostname', 'github.com', 'graphql',
    '--paginate', '--slurp', '-f', 'query=' + query, '-f', 'owner=' + owner, '-f', 'repo=' + repo,
    '-F', 'number=' + prNumber(number)], { signal, windowsHide: true, timeout: 45000, maxBuffer: 16 * 1024 * 1024 }));
  return parsePages(repository, number, JSON.parse(stdout));
}

export async function unchanged(target, read) {
  const fresh = await read();
  check(fresh.fingerprint === target.fingerprint, 'PR 或审查意见已变化，请重新运行 /codex-workflow。');
  return fresh;
}

export function reviewTool(target, read) {
  let fetched = false;
  return {
    list: [{ name: 'github_review_notes', description: 'Fetch current unresolved Codex review notes for the confirmed PR.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    async call(name, args = {}) {
      check(name === 'github_review_notes' && Object.keys(args).length === 0, 'Unknown review request');
      const { notes } = await unchanged(target, read);
      fetched = true;
      return { content: [{ type: 'text', text: JSON.stringify(notes) }] };
    },
    fetched: () => fetched,
  };
}

// The UI process owns confirmation and the live MCP endpoint. This child only
// prepares a tested commit or publishes its exact SHA. No transcript in argv.
export async function worker(job, dir, remote, invoke) {
  const { target, phase } = job;
  const agent = subagent(dir, invoke, remote, target.branch);
  const state = { head: target.head, pr: target.number };
  if (phase === 'push') {
    await agent.push({ ...state, pending: job.pending });
    return { sha: job.pending.sha };
  }
  check(phase === 'edit', 'Unknown revision phase');
  return agent.work({ ...state, goal: 'Review the findings and apply only supported in-scope changes for this PR.',
    spec: { iteration: job.iteration, title: target.title, base: target.base, branch: target.branch,
      repository: target.repository, pr: target.number, session: job.session },
    review: { id: target.number, notes: job.notes } }, '');
}

export function revisionDir(target) {
  return join(storage(target.repository), 'existing-pr', String(prNumber(target.number)));
}

export async function revise({ target, session, sessionId, iteration, read, executeJob, signal, dir = revisionDir(target) }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return locked(dir, async () => {
    const file = join(dir, 'state.json');
    const prior = existsSync(file) && JSON.parse(readFileSync(file, 'utf8'));
    const { notes, ...meta } = target;
    const source = hash([sessionId, session, iteration?.document?.sha256]);
    check(notes.length > 0, '没有待处理的审查意见。');
    if (prior?.fingerprint === target.fingerprint && prior.phase === 'pushed') return prior;
    const fresh = async () => {
      signal?.throwIfAborted();
      return unchanged(target, read);
    };
    await fresh();
    let pending;
    if (prior?.fingerprint === target.fingerprint && prior.phase === 'prepared' && prior.source === source) {
      pending = prior.pending;
    } else {
      const tool = reviewTool(target, read);
      pending = await executeJob({ phase: 'edit', target: meta, session, iteration, notes }, tool);
      check(tool.fetched(), 'Codex 未读取 GitHub 审查意见，拒绝推送。');
      if (pending.skipped) return { phase: 'skipped', report: pending.report };
      saveState(dir, { phase: 'prepared', fingerprint: target.fingerprint, source, pending });
    }
    await fresh();
    signal?.throwIfAborted();
    const { sha } = await executeJob({ phase: 'push', target: meta, pending });
    check(sha === pending.sha, 'Unexpected push result');
    const result = { phase: 'pushed', fingerprint: target.fingerprint, number: target.number,
      head: target.head, sha, url: target.url + '/commits/' + sha, report: pending.report, count: notes.length };
    saveState(dir, result);
    return result;
  });
}

if (import.meta.main) {
  try {
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) input += chunk;
    const job = JSON.parse(input);
    check(job.target.repository.toLowerCase() === config.repository.toLowerCase(), 'Repository mismatch');
    if (job.phase === 'edit') check(existsSync(join(gradleHome, 'wrapper', 'dists')),
      '请按 README 先预热工作流专用的 Gradle 缓存。');
    console.log(JSON.stringify(await worker(job, revisionDir(job.target))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message.slice(0, 500) }));
    process.exitCode = 1;
  }
}
