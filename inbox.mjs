import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { github } from './github.mjs';
import { check, config } from './runtime.mjs';

// External Codex connector feedback is informational. Never feed this inbox
// into the managed branch's approval / push state machine.
export const pilot = config.pilot;
export const storage = (repo = config.repository) => resolve(process.env.DSH_RUNS_DIR || join(homedir(), '.dsh-codex-workflow'), repo);
const bot = item => item.user?.login === 'chatgpt-codex-connector[bot]';
const newest = (a, b) => b.time.localeCompare(a.time) || b.id - a.id;

export function prNumber(value) {
  check(Number.isSafeInteger(value) && value > 0, 'Expected a positive PR number');
  return value;
}

function receipt(comment, head) {
  const body = comment.body ?? '';
  const data = body.match(/<!--\s*codex-review-state:v1\s+(.+?)\s*-->/);
  let code;
  if (data) {
    try { code = JSON.parse(data[1]).code_review; } catch { return null; }
    if (code?.status !== 'completed') return null;
  } else if (!body.includes('<!-- codex-review-receipt:v1 -->')) return null;
  const short = body.match(/Reviewed commit:\*{2}\s*`([a-f0-9]{10,40})`/i)?.[1];
  const sha = code?.commit_sha ?? (short && head.startsWith(short) ? head : short);
  if (!sha) return null;
  return { id: comment.id, sha, time: comment.updated_at || comment.created_at,
    url: comment.html_url, hasFindings: code?.has_any_findings, unresolved: code?.has_unresolved_findings,
    text: body.replace(/<!--[\s\S]*?-->/g, '').split('<details>')[0].trim() };
}

export function collect(pr, reviews, inline, discussion) {
  const head = pr.head.sha;
  const receipts = discussion.filter(bot).map(c => receipt(c, head)).filter(Boolean).sort(newest);
  const reports = reviews.filter(r => bot(r) && r.submitted_at && r.commit_id &&
    ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(r.state))
    .map(r => ({ id: r.id, sha: r.commit_id, time: r.submitted_at, url: r.html_url,
      text: (r.body ?? '').split('<details>')[0].trim() })).sort(newest);
  const entries = [...reports, ...receipts].sort(newest);
  const latest = entries.find(e => e.sha === head) ?? entries[0];
  const sha = latest?.sha;
  const matching = reports.filter(r => r.sha === sha);
  const reviewIds = new Set(matching.map(r => r.id));
  const findings = inline.filter(c => bot(c) && !c.in_reply_to_id && reviewIds.has(c.pull_request_review_id))
    .map(c => ({ id: c.id, reviewId: c.pull_request_review_id, path: c.path,
      line: c.line ?? c.original_line, outdated: c.line === null, url: c.html_url,
      text: c.body, time: c.updated_at || c.created_at })).sort(newest);
  const unique = [...new Map(findings.map(c => [c.id, c])).values()];
  const summary = receipts.find(r => r.sha === sha && typeof r.hasFindings === 'boolean');
  const status = !latest ? 'pending' : sha !== head ? 'stale' : unique.length ? 'findings'
    : summary?.hasFindings === false ? 'no-findings' : 'reported';
  return {
    pr: pr.number, title: pr.title, url: pr.html_url, branch: pr.head.ref, state: pr.state,
    head, reviewed: sha, status, latest, summary, reviews: matching, findings: unique,
  };
}

const pathFor = (root, number) => join(root, 'inbox', prNumber(number) + '.json');

export function cached(number, root = storage()) {
  const path = pathFor(root, number);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

export async function syncOne(number, api, root = storage()) {
  const pr = await api.getPull(prNumber(number));
  check(pr.number === number && pr.base.repo.full_name === config.repository, 'Unexpected repository or PR');
  const result = collect(pr, await api.reviews(number), await api.inline(number), await api.discussion(number));
  check((await api.getPull(number)).head.sha === result.head, 'Head moved during import. Retry.');
  const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  const previous = cached(number, root);
  if (previous?.digest === digest) return { ...previous, changed: false };
  const entry = { ...result, digest, changedAt: new Date().toISOString() };
  mkdirSync(join(root, 'inbox'), { recursive: true, mode: 0o700 });
  const file = pathFor(root, number);
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(entry), { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, file);
  return { ...entry, changed: true };
}

export function digest(entry) {
  const { pr, title, branch, head, reviewed, status, changed, changedAt, state, url } = entry;
  return { pr, title, branch, head, reviewed, status, changed, changedAt, state, url,
    count: entry.findings.length, latestUrl: entry.latest?.url };
}

export async function refresh(numbers = pilot, api = github(), root = storage()) {
  const results = [];
  for (const number of new Set(numbers)) {
    try { results.push(digest(await syncOne(number, api, root))); }
    catch (error) { results.push({ pr: number, error: error.message }); }
  }
  return results;
}

if (import.meta.main) {
  const details = process.argv[2] === '--details';
  const numbers = process.argv.slice(details ? 3 : 2).map(value => prNumber(Number(value)));
  if (details) check(numbers.length === 1, 'Supply one PR number after --details');
  const results = await refresh(numbers.length ? numbers : pilot);
  console.log(JSON.stringify(details && !results[0].error ? cached(numbers[0]) : results));
  if (results.some(r => r.error)) process.exitCode = 1;
}
