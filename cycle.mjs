import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { check, config, retryRead } from './runtime.mjs';
import { locked, saveState } from './dsh.mjs';
import { inspect, revisionDir, revise } from './revision.mjs';
import { projectDocument } from './guidance.mjs';

const execute = promisify(execFile);
const marker = target => '<!-- dsh-codex-review-request:v1:' + target.head + ' -->';
const endpoint = target => 'repos/' + target.repository + '/issues/' + target.number + '/comments';
const gh = { windowsHide: true, timeout: 45000, maxBuffer: 16 * 1024 * 1024 };

// A lack of threads, a thumbs-up or a human comment is never a clean verdict.
export function receipt(target, discussion) {
  let requested = false;
  const states = [];
  for (const c of discussion) {
    const body = c.body ?? '';
    if (c.user?.login === target.author && c.user.type === 'User' &&
        (body.includes(marker(target)) || (/^@codex\s+review\b/i.test(body.trim()) &&
          Date.parse(c.created_at) >= Date.parse(target.committed)))) requested = true;
    if (c.user?.login !== 'chatgpt-codex-connector[bot]' || c.user.type !== 'Bot') continue;
    const data = body.match(/<!--\s*codex-review-state:v1\s+(.+?)\s*-->/s);
    if (!data) continue;
    let review;
    try { review = JSON.parse(data[1]).code_review; } catch { continue; }
    if (review?.commit_sha !== target.head) continue;
    states.push({ review, time: c.updated_at ?? c.created_at, url: c.html_url });
  }
  const latest = states.sort((a,b) => b.time.localeCompare(a.time))[0];
  const result = latest?.review;
  const completed = result?.status === 'completed';
  const clean = completed && result.has_any_findings === false && result.has_unresolved_findings === false;
  const pending = result && !completed;
  return { requested: requested || Boolean(result), url: latest?.url,
    verdict: pending ? 'waiting' : target.notes.length ? 'findings' : clean ? 'clean' : 'waiting' };
}

export async function snapshot(repository, number, signal) {
  const target = await inspect(repository, number, signal);
  const { stdout } = await retryRead(() => execute('gh', ['api', '--hostname', 'github.com',
    endpoint(target) + '?per_page=100', '--paginate', '--slurp'], { ...gh, signal }));
  return { ...target, receipt: receipt(target, JSON.parse(stdout).flat()) };
}

async function request(target, signal) {
  signal.throwIfAborted();
  const job = execute('gh', ['api', '--hostname', 'github.com', endpoint(target),
    '--method', 'POST', '--input', '-'], { ...gh, signal });
  job.child.stdin.on('error', () => {});
  job.child.stdin.end(JSON.stringify({ body: '@codex review\n\n' + marker(target) }));
  const result = JSON.parse((await job).stdout);
  check(result.user?.login === target.author && result.body.includes(marker(target)), 'Review request not confirmed');
  return result.html_url;
}

export const cycleDir = target => join(revisionDir(target), 'cycle');
export function cycleState(dir) {
  const file = join(dir, 'state.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

export function statusText(state) {
  if (!state) return '此 PR 还没有运行记录。';
  const title = { waiting: '等待 Codex 审查', requesting: '正在请求审查', revising: 'Codex 正在修订',
    clean: 'Codex 未发现问题，可以开始人工审查', stopped: '已停止，未判定为通过', error: '运行中断，未判定为通过' };
  return ['#' + state.number + ' · ' + title[state.phase] + ' · ' + state.rounds.length + ' 轮修订',
    state.head.slice(0, 12) + ' · ' + state.url, state.receipt, state.reason,
    ...state.rounds.map(r => r.url + '\n' + r.summary + '\n测试　' + r.tests),
    ...state.skipped].filter(Boolean).join('\n');
}

export async function cycle({ initial, beforeEdit, resume, recovered, cfg, read, executeJob, signal, session, sessionId,
  post = request, fix = revise, progress, dir = cycleDir(initial), now = Date.now,
  delay = ms => sleep(ms, undefined, { signal }), firstRequest = true }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return locked(dir, async () => {
    const old = cycleState(dir);
    const replay = old && recovered && recovered.sha === initial.head && recovered.head === old.head &&
      initial.branch === old.branch && (recovered.report ?? recovered.pending?.report);
    if (replay) {
      old.rounds.push({ sha: initial.head, url: initial.url + '/commits/' + initial.head,
        summary: replay.summary.slice(0, 600), tests: replay.tests.slice(0, 300) });
      old.head = initial.head;
      old.request = old.receipt = null;
      saveState(dir, old);
    }
    const state = old?.head === initial.head && old.branch === initial.branch ? old :
      { number: initial.number, head: initial.head, url: initial.url, branch: initial.branch,
        rounds: [], skipped: [], intent: null };
    const lastFailure = resume && old?.head === initial.head ? old.reason : undefined;
    const record = (phase, reason = '') => {
      Object.assign(state, { phase, reason });
      saveState(dir, state);
      progress?.(state);
      return state;
    };
    const current = async () => {
      signal.throwIfAborted();
      const t = await read();
      signal.throwIfAborted();
      check(t.repository === initial.repository && t.number === initial.number && t.base === initial.base
        && t.author === initial.author && t.branch === initial.branch && t.head === state.head,
      'PR 身份或提交发生变化，已停止，未接管外部提交。');
      return t;
    };
    try {
      let deadline = now() + config.reviewTimeoutSeconds * 1000;
      let shouldRequest = firstRequest || Boolean(replay);
      for (;;) {
        const target = await current();
        const review = target.receipt;
        state.receipt = review.url;
        if (review.verdict === 'clean') {
          const final = await current();
          check(final.receipt.verdict === 'clean' && !final.notes.length, '审查结果已变化，请重新启动。');
          return record('clean');
        }
        if (review.verdict === 'waiting') {
          if (now() >= deadline) return record('stopped', '审查超时。请检查 GitHub 上的 Codex 回执。');
          if (shouldRequest && !review.requested && state.intent !== target.head) {
            // Persist intent before POST. Never replay a write after an ambiguous response.
            state.intent = target.head;
            record('requesting');
            state.request = await post(target, signal);
          }
          record('waiting');
          await delay(Math.min(config.pollSeconds * 1000, Math.max(0, deadline - now())));
          continue;
        }
        if (state.rounds.length >= cfg.maxRounds) return record('stopped', '已达到修订上限，仍有审查意见。');
        await beforeEdit?.(target);
        record('revising');
        const document = projectDocument(cfg);
        const iteration = { document, previousFailure: resume ? lastFailure : undefined, round: state.rounds.length + 1, previous: state.rounds.slice(-3) };
        const result = await fix({ target, resume, session, sessionId, signal, iteration, executeJob,
          read: async () => {
            const next = await current();
            check(next.receipt.verdict === 'findings', '审查状态发生变化。');
            check(projectDocument(cfg)?.sha256 === document?.sha256, '项目文档已变化，请重新启动。');
            return next;
          } });
        resume = false;
        for (const d of result.report.decisions ?? []) {
          if (d.choice !== 'accept') state.skipped.push('第 ' + iteration.round + ' 轮 ' +
            (d.choice === 'reject' ? '未采纳' : '部分采纳') + ' ' + d.id + ' · ' + d.reason.slice(0, 400));
        }
        if (result.phase === 'skipped') return record('stopped', '没有可安全采纳的意见，未创建空提交。');
        check(result.phase === 'pushed' && /^[0-9a-f]{40}$/.test(result.sha)
          && result.sha !== state.head, 'Missing verified push');
        if (result.resolved?.length) state.skipped.push('第 ' + iteration.round + ' 轮已解决 ' + result.resolved.length + ' 条讨论。');
        state.rounds.push({ sha: result.sha, url: result.url, summary: result.report.summary.slice(0, 600),
          tests: result.report.tests.slice(0, 300) });
        state.head = result.sha;
        state.receipt = state.request = null;
        shouldRequest = true;
        record('waiting');
        deadline = now() + config.reviewTimeoutSeconds * 1000;
      }
    } catch (error) {
      return record(signal.aborted ? 'stopped' : 'error', signal.aborted ? '任务已取消。' : error.message.slice(0, 480));
    }
  });
}
