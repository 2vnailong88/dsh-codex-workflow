import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { check } from './runtime.mjs';
import { createHash } from 'node:crypto';

const exec = promisify(execFile);
const inspect = 'query($id:ID!){viewer{login} node(id:$id){... on PullRequestReviewThread{id isResolved viewerCanResolve pullRequest{number state headRefOid headRefName repository{nameWithOwner} author{login}} comments(first:1){totalCount nodes{id body author{login} pullRequestReview{state commit{oid}}}}}}}';
const resolve = 'mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}';
async function graphql(query, id, signal) {
  const { stdout } = await exec('gh', ['api','--hostname','github.com','graphql','-f','query=' + query,'-f','id=' + id],
    { signal, windowsHide: true, timeout: 30000 });
  const { data, errors } = JSON.parse(stdout);
  check(data && !errors?.length, '无法核对 GitHub 讨论串。');
  return data;
}

export function threadPlan(notes, report) {
  return notes.filter(n => n.thread && n.solo && report.passed === true && report.fixedIds?.includes(n.id)
    && report.decisions?.some(d => d.id === n.id && d.choice === 'accept'))
    .map(n => ({ thread: n.thread, id: n.id, digest: createHash('sha256').update(n.text).digest('hex') }));
}

export async function closeThreads(target, record, signal, api = graphql) {
  const closed = [];
  for (const note of record.threads ?? []) {
    signal?.throwIfAborted();
    const { viewer, node } = await api(inspect, note.thread, signal);
    const pr = node?.pullRequest;
    check(node?.id === note.thread && pr?.repository.nameWithOwner === target.repository &&
      pr.number === target.number && pr.headRefName === target.branch && pr.state === 'OPEN' &&
      pr.headRefOid === record.sha && pr.author.login === viewer.login && viewer.login === target.author,
    '讨论串或 PR 状态已变化，停止自动解决。');
    if (node.isResolved) continue;
    const c = node.comments.nodes[0];
    if (node.comments.totalCount !== 1 || c?.id !== note.id || c.pullRequestReview?.commit?.oid !== record.head ||
        !['COMMENTED','CHANGES_REQUESTED'].includes(c.pullRequestReview.state) ||
        createHash('sha256').update(c.body).digest('hex') !== note.digest) continue;
    check(node.viewerCanResolve, '当前账号无权解决审查讨论串。');
    const result = (await api(resolve, note.thread, signal)).resolveReviewThread?.thread;
    check(result?.id === note.thread && result.isResolved, 'GitHub 未确认讨论串已解决。');
    closed.push(note.id);
  }
  return closed;
}
