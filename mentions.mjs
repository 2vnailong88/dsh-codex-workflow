import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { check, config, nonempty } from './runtime.mjs';
import { storage, prNumber } from './inbox.mjs';

const marker = item => '<!-- dsh-answer:v1:' + item.kind + ':' + item.id + ' -->';
const exec = promisify(execFile);
const version = settings => JSON.stringify({ ...settings, authors: [...settings.authors] });

export function requestText(body, handle) {
  if (!nonempty(body) || body.includes('<!-- dsh-answer:') || body.includes('<!-- dsh-codex-review-request:')) return null;
  const plain = body.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/^(?:[ ]{4}|\t|[ ]*>).*$/gm, '')
    .replace(/^(?: {0,3})(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\s*\1.*$|(?![\s\S]))/gm, '')
    .replace(/\x60[^\x60\n]*\x60/g, '');
  const tag = new RegExp('(?:^|[\\s，。！？：])@' + handle + '(?![a-z0-9_-])', 'i');
  return tag.test(plain) ? plain.replace(tag, ' ').trim().replace(/[ \t]+/g, ' ').slice(0, 4000)
    || 'Review this pull request.' : null;
}

export function requests(snapshot, settings, since = 0) {
  const result = [];
  for (const kind of ['discussion', 'inline', 'reviews']) {
    for (const item of snapshot[kind]) {
      const account = item.user?.login?.toLowerCase();
      if (item.user?.type !== 'User' || !settings.authors.has(account)) continue;
      const pinned = settings.authors.get(account);
      if (pinned && String(item.user.id) !== pinned) continue;
      if (kind === 'reviews' && (!item.submitted_at || item.state === 'DISMISSED')) continue;
      const time = Date.parse(item.submitted_at || item.created_at);
      const question = requestText(item.body, settings.handle);
      if (!question || !(time >= since)) continue;
      const top = kind === 'inline' ? item.in_reply_to_id || item.id : null;
      if (top && !snapshot.inline.some(c => c.id === top && !c.in_reply_to_id)) continue;
      const candidate = { id: item.id, kind, top, account, userId: item.user.id, time, question,
        url: item.html_url, path: item.path, line: item.line ?? item.original_line,
        revision: createHash('sha256').update(item.body).digest('hex') };
      const replies = top ? snapshot.inline : snapshot.discussion;
      if (!replies.some(r => r.body?.includes(marker(candidate)))) result.push(candidate);
    }
  }
  return result.sort((a, b) => a.time - b.time);
}

// Never pass a session transcript to the responder. Local conversation terms
// can select public diff identifiers. Only intentionally public user notes
// for this exact PR may add free text to the model input.
export async function contextFor(data, number, diff) {
  const end = data.persistedEventCount ?? data.seq;
  const events = await data.readEvents(Math.max(data.inheritedEventCount ?? 0, end - 250), end);
  const symbols = new Set(diff.match(/\b[A-Za-z_][A-Za-z0-9_]{5,}\b/g));
  const hints = new Set(), notes = [];
  for (const event of [...events].reverse()) {
    const user = event.type === 'user/message';
    if (!user && event.type !== 'assistant/message') continue;
    const message = user ? event.data : event.data.message;
    if (user && (message.source?.type ?? message.source?.kind ?? message.source) !== 'user') continue;
    for (const block of message.content ?? []) {
      if (block.type !== 'text' || !nonempty(block.text)) continue;
      for (const token of block.text.match(/\b[A-Za-z_][A-Za-z0-9_]{5,}\b/g) ?? []) {
        if (symbols.has(token) && hints.size < 50) hints.add(token);
      }
      const prefix = 'PR-PUBLIC #' + number + ':';
      if (user && block.text.startsWith(prefix) && notes.length < 5) {
        const note = block.text.slice(prefix.length).split(/\r?\n/)[0].trim().slice(0, 500);
        if (note && safeText(note)) notes.push(note);
      }
    }
  }
  return { relevantSymbols: [...hints], publicNotes: notes };
}

function safeText(text) {
  return !/(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]{12}|Bearer\s+|-----BEGIN|[A-Z]:[\\/]|\/(?:home|Users)\/|(?:password|secret|api.key|token)\s*[:=]|<!--)/i.test(text);
}

export function replyBody(item, answer, head) {
  check(nonempty(answer) && answer.length <= 8000 && safeText(answer), 'Unsafe or invalid answer');
  const clean = answer.replaceAll('@', '＠');
  const link = item.top ? '' : ' · [original comment](' + item.url + ')';
  return marker(item) + '\n\n@' + item.account + link + ' · Codex · ' + head.slice(0, 10) + '\n\n' + clean;
}

export function client(repository, number) {
  prNumber(number);
  const prefix = 'repos/' + repository + '/';
  const pull = 'pulls/' + number;
  const discussion = 'issues/' + number + '/comments';
  async function api(path, type, body) {
    const flags = type === 'list' ? ['--paginate', '--slurp']
      : type === 'diff' ? ['--header', 'Accept: application/vnd.github.diff']
        : type === 'post' ? ['--method', 'POST', '--input', '-'] : [];
    const job = exec('gh', ['api', '--hostname', 'github.com', prefix + path, ...flags],
      { cwd: import.meta.dirname, windowsHide: true, timeout: 40_000, maxBuffer: 16 * 1024 * 1024 });
    job.child.stdin.end(body ? JSON.stringify({ body }) : undefined);
    const { stdout } = await job;
    return type === 'diff' ? stdout : type === 'list' ? JSON.parse(stdout).flat() : JSON.parse(stdout);
  }
  return {
    async snapshot() {
      const pr = await api(pull);
      check(pr.number === number && pr.base.repo.full_name.toLowerCase() === repository.toLowerCase(),
        'Unexpected pull request');
      if (pr.state !== 'open') return { pr, discussion: [], inline: [], reviews: [] };
      const list = path => api(path + '?per_page=100', 'list');
      const [comments, inline, reviews] = await Promise.all([list(discussion), list(pull + '/comments'), list(pull + '/reviews')]);
      return { pr, discussion: comments, inline, reviews };
    },
    diff: () => api(pull, 'diff'),
    post: (item, body) => api(item.top ? pull + '/comments/' + item.top + '/replies' : discussion, 'post', body),
  };
}

export async function respond({ api, snapshot, item, settings, data, generate, publish, current, reserve }) {
  const { pr } = snapshot;
  const head = pr.head.sha;
  const diff = await api.diff();
  check(diff.startsWith('diff --git ') && Buffer.byteLength(diff) <= config.maxDiffBytes
    && !/^Binary files |^GIT binary patch/m.test(diff)
    && diff.match(/^diff --git /gm)?.length === pr.changed_files, 'Incomplete or oversized diff');
  const thread = item.top ? snapshot.inline.filter(c => (c.in_reply_to_id || c.id) === item.top)
    .slice(-8).map(c => ({ author: c.user.login, text: c.body.slice(0, 1200) })) : [];
  const context = await contextFor(data, pr.number, diff);
  const answer = await generate({ question: item.question, path: item.path, line: item.line, thread,
    title: pr.title, description: pr.body?.slice(0, 4000), head, diff, context });
  const body = replyBody(item, answer, head);
  const fresh = await api.snapshot();
  const match = requests(fresh, settings).find(c => c.id === item.id && c.kind === item.kind);
  check(fresh.pr.state === 'open' && fresh.pr.head.sha === head && match?.revision === item.revision
    && match.userId === item.userId && match.top === item.top && current(), 'Context changed. Discarded draft.');
  if (!publish) return { preview: body, head };
  check(settings.autoReply && settings.listen, 'Posting disabled');
  reserve(); // Atomic local write intent before a single irreversible API call.
  const posted = await api.post(item, body);
  return { url: posted.html_url, head };
}

const read = path => JSON.parse(readFileSync(path, 'utf8'));

export function mentions(ctx, settings, generate) {
  const live = new Map(), reports = new Map();
  let running = false, disposed = false, lastPolicy, next = 0, since = Date.now();
  const dirFor = (cfg, n) => join(storage(cfg.repository), 'mentions', String(prNumber(n)));
  const fileFor = (cfg, n) => join(dirFor(cfg, n), 'binding.json');
  async function inspect(cfg, n, preview) {
    const file = fileFor(cfg, n);
    if (!existsSync(file)) return { pr: n, status: 'not-bound' };
    const binding = read(file);
    const api = client(cfg.repository, n);
    const snapshot = await api.snapshot();
    const available = requests(snapshot, cfg, preview ? 0 : Math.max(since, binding.boundAt));
    const fileOf = item => join(dirFor(cfg, n), item.kind + '-' + item.id + '.json');
    const item = preview ? available.at(-1) : available.find(c => !existsSync(fileOf(c)));
    if (!item) return { pr: n, status: 'idle' };
    const data = live.get(file)?.readonlyView() ??
      await ctx.get('sessionData').open(binding.session, { mode: 'read' });
    const result = await respond({
      api, snapshot, item, settings: cfg, data, generate, publish: !preview && cfg.autoReply,
      current: () => !disposed && version(settings()) === version(cfg) && read(file).session === binding.session,
      reserve: () => writeFileSync(fileOf(item), JSON.stringify({ pending: true }), { flag: 'wx', mode: 0o600 }),
    });
    if (!preview) writeFileSync(fileOf(item), JSON.stringify(result), { mode: 0o600 });
    return { pr: n, request: item.url, ...result };
  }
  async function tick() {
    if (running || disposed) return;
    running = true;
    try {
      const cfg = settings();
      if (version(cfg) !== lastPolicy) {
        lastPolicy = version(cfg);
        since = Date.now();
        next = 0;
        reports.clear();
      }
      if (!cfg.repository || !cfg.listen || !cfg.authors.size || Date.now() < next) return;
      next = Date.now() + cfg.intervalSeconds * 1000;
      for (const n of cfg.prs) {
        if (disposed || version(settings()) !== lastPolicy) break;
        try {
          const result = await inspect(cfg, n, false);
          if (result.status !== 'idle' || !reports.has(n)) reports.set(n, result);
        } catch { reports.set(n, { pr: n, status: 'failed', detail: 'Check binding, gh, Codex and PR head.' }); }
      }
    } finally { running = false; }
  }
  const timer = setInterval(() => tick().catch(() => {}), 10_000);
  timer.unref();
  void tick().catch(() => {});
  return {
    close() { disposed = true; clearInterval(timer); live.clear(); },
    async control({ action, pr }, agent) {
      const cfg = settings();
      if (action === 'status') return { listen: cfg.listen, autoReply: cfg.autoReply, handle: cfg.handle,
        prs: cfg.prs.map(n => ({ pr: n, bound: existsSync(fileFor(cfg, n)), last: reports.get(n) })) };
      check(cfg.prs.includes(pr), 'Select this PR in dsh plugin settings first');
      const file = fileFor(cfg, pr);
      if (action === 'preview') return inspect(cfg, pr, true);
      check(['bind', 'unbind'].includes(action), 'Unknown mention action');
      if (existsSync(file)) check(read(file).session === agent.session.id, 'Already bound to a different session');
      if (action === 'unbind') {
        const { unlinkSync } = await import('node:fs');
        if (existsSync(file)) unlinkSync(file);
        live.delete(file);
        reports.delete(pr);
        return { pr, bound: false };
      }
      mkdirSync(dirFor(cfg, pr), { recursive: true, mode: 0o700 });
      if (!existsSync(file)) writeFileSync(file, JSON.stringify({ session: agent.session.id, boundAt: Date.now() }),
        { flag: 'wx', mode: 0o600 });
      live.set(file, agent.session);
      return { pr, bound: true };
    },
  };
}
