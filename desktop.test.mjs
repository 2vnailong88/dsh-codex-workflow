import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cached, collect, refresh, syncOne } from './inbox.mjs';
import { capabilities, openBridge, permissions, sharedSkill } from './bridge.mjs';
import { apply, inboxControl, registerDesktop } from './desktop.mjs';
import { feedback } from './github.mjs';
import { config, configureJava, run, windowsCodex } from './runtime.mjs';
import { bridgeOptions } from './subagent.mjs';

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(), 'codex-desktop-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const head = 'a'.repeat(40);
const old = 'b'.repeat(40);
const user = { login: 'chatgpt-codex-connector[bot]' };
const pr = number => ({ number, state: 'open', base: { repo: { full_name: config.repository } },
  head: { sha: head, ref: 'existing-branch' } });
const report = { user, id: 9, state: 'COMMENTED', submitted_at: '2026-12-13', commit_id: head };
const comment = { user, id: 8, pull_request_review_id: 9, body: 'Review finding', path: 'Example.java',
  line: 4, created_at: '2026-12-13' };
const receipt = { user, id: 7, created_at: '2026-12-13', body: '<!-- codex-review-receipt:v1 -->\n' +
  '**Reviewed commit:** ' + String.fromCharCode(96) + head.slice(0, 10) + String.fromCharCode(96) };
const summary = { user, id: 6, updated_at: '2026-12-13', body: '<!-- codex-review-state:v1 ' +
  JSON.stringify({ code_review: { commit_sha: head, has_any_findings: false, status: 'completed' } }) + ' -->' };

test('conversation-only Codex review is informative and never a managed approval', () => {
  const result = collect(pr(101), [], [], [summary, receipt]);
  assert.equal(result.status, 'no-findings');
  assert.equal(result.reviewed, head);
  assert.equal(feedback([summary, receipt, report], head), null);
  assert.equal(collect(pr(101), [], [], [receipt]).status, 'reported');
  assert.equal(collect(pr(101), [], [], [{ ...summary, user: { login: 'other' } }]).status, 'pending');
});

test('only connector inline comments linked to reviews for the selected head are returned', () => {
  const past = { ...report, id: 3, commit_id: old };
  const result = collect(pr(102), [past, report], [
    comment, comment, { ...comment, id: 42, in_reply_to_id: 8 },
    { ...comment, id: 5, user: { login: 'other' } }, { ...comment, id: 4, pull_request_review_id: 3 },
  ], []);
  assert.equal(result.status, 'findings');
  assert.deepEqual(result.findings.map(c => c.id), [8]);
  assert.equal(collect(pr(102), [past], [], []).status, 'stale');
});

test('cache survives partial failures, repeated imports and a moving PR head', async t => {
  const dir = scratch(t);
  const api = { getPull: pr, reviews: () => [report], discussion: () => [], inline: n => {
    if (n === 103) throw new Error('offline');
    return [comment];
  } };
  const pilot = [101, 102, 103, 104];
  const results = await refresh(pilot, api, dir);
  assert.deepEqual(results.map(r => r.pr), [101, 102, 103, 104]);
  assert.equal(results[2].error, 'offline');
  assert.equal(results[3].changed, true);
  assert.equal((await syncOne(104, api, dir)).changed, false);
  let reads = 0;
  await assert.rejects(syncOne(104, { ...api, getPull: n =>
    ++reads === 1 ? pr(n) : { ...pr(n), head: { sha: old } } }, dir), /Head moved/);
  assert.equal(cached(104, dir).head, head);
  assert.equal(cached(103, dir), null);
  assert.throws(() => cached('../state', dir));
  const calls = [];
  const inbox = inboxControl(async ids => { calls.push(ids); return results; }, dir, pilot);
  t.after(inbox.stop);
  assert.equal((await inbox.read({ mode: 'cached', pr: 102 })).findings[0].line, 4);
  assert.equal(calls.length, 0);
  assert.equal((await inbox.read({ mode: 'watch' })).watching, true);
  assert.deepEqual(calls, [pilot]);
  assert.equal((await inbox.read({ mode: 'unwatch' })).watching, false);
});

test('Desktop registers scoped tools, blocks other workspaces and releases resources', async () => {
  const registered = new Map();
  const cleanup = [];
  const ctx = {
    tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); } },
    workingDirectory: { ensure: async () => 'relative' },
    effect(fn) { cleanup.push(fn()); },
  };
  apply(ctx, { repository: 'example/repo' });
  assert.deepEqual([...registered.keys()], ['codex_reviews', 'codex_mentions', 'codex_skill', 'codex_workflow']);
  await assert.rejects(registered.get('codex_reviews').execute({}, { agent: {} }), /local session/);
  for (const dispose of cleanup) dispose();
  assert.equal(registered.size, 0);
});

test('Windows prefers a native Codex on PATH and ignores checkout-relative entries', () => {
  const seen = [];
  const found = windowsCodex(';.\\bin;.;"C:\\CLI Tools";D:\\Other', () => assert.fail('unnecessary lookup'),
    path => { seen.push(path); return true; });
  assert.equal(found, 'C:\\CLI Tools\\codex.exe');
  assert.deepEqual(seen, [found]);
});

test('Windows desktop PATH without codex resolves the installed app across package updates', () => {
  for (const version of ['1.0', '2.0']) {
    const root = 'D:\\Program Files\\WindowsApps\\OpenAI.Codex_' + version;
    const exe = root + '\\app\\resources\\codex.exe';
    assert.equal(windowsCodex('C:\\Windows;C:\\npm', () => root, path => path === exe), exe);
  }
  assert.throws(() => windowsCodex('', () => '', () => false), /找不到 Codex CLI/);
  assert.throws(() => windowsCodex('', () => 'C:\\Missing', () => false), /codex.exe/);
});

test('build JDK is scoped to the worker and Windows Path is replaced case-insensitively', () => {
  const env = { Path: 'existing', Java_Home: 'old' };
  configureJava(env, 'C:\\tools\\jdk', 'win32', path => /^C:\\tools\\jdk\\bin\\javac?\.exe$/.test(path));
  assert.deepEqual(env, { Path: 'C:\\tools\\jdk\\bin;existing', JAVA_HOME: 'C:\\tools\\jdk' });
  assert.throws(() => configureJava(env, 'relative', 'win32'), /Invalid JDK/);
});

test('PTC slash preview, start and rechecks use the shared snapshot without dispatching model tools', async t => {
  const root = scratch(t);
  const cwd = join(root, 'checkout');
  mkdirSync(cwd);
  const repository = 'example/repo';
  run('git', ['init', '-q'], { cwd });
  run('git', ['remote', 'add', 'origin', 'https://github.com/' + repository + '.git'], { cwd });
  const previous = process.env.DSH_RUNS_DIR;
  process.env.DSH_RUNS_DIR = root;
  const cleanup = [], registry = new Map();
  t.after(() => {
    for (const dispose of cleanup.reverse()) dispose();
    if (previous === undefined) delete process.env.DSH_RUNS_DIR;
    else process.env.DSH_RUNS_DIR = previous;
  });
  let hooks;
  let slash, dispatched = 0, reads = 0, changeRepo = false;
  const ctx = {
    effect: fn => cleanup.push(fn()),
    get: name => name === 'jobs' && { start(spec) {
      assert.equal(spec.owner, 'test');
      hooks = spec.run({ updateProgress() {} });
      return 'job-42';
    } },
    inject: (_, fn) => fn({ commands: { register: cmd => { slash = cmd; } } }),
    workingDirectory: { ensure: async () => cwd },
    tools: {
      register(tool) { registry.set(tool.name, tool); return () => registry.delete(tool.name); },
      execute() { dispatched++; throw Error('unknown tool "codex_reviews"; tools you can call directly: run_code'); },
    },
  };
  registerDesktop(ctx, {}, async (repo, number, signal) => {
    assert.equal(repo, repository);
    assert.equal(number, 42);
    signal.throwIfAborted();
    reads++;
    if (changeRepo) run('git', ['remote', 'set-url', 'origin', 'https://github.com/example/other.git'], { cwd });
    return { repository, number, head, author: 'alice', branch: 'feature', base: 'main',
      notes: [], receipt: { verdict: 'clean' }, title: 'Example', url: 'https://example.org/42' };
  });
  const agent = { session: { id: 'test', readonlyView: () => ({ seq: 0, readEvents: () => [] }) } };
  const signal = new AbortController().signal;
  const submit = rawInput => slash.handler({ agent, signal, rawInput });
  assert.equal((await submit('preview 42')).kind, 'success');
  assert.equal(slash.recordInput, true);
  assert.match((await submit('start 42')).text, /job-42/);
  assert.match((await hooks.done).result, /人工审查/);
  assert.equal(reads, 4);
  const { json } = await registry.get('codex_reviews').execute({ mode: 'snapshot', pr: 42 }, { agent, signal });
  assert.equal(JSON.parse(json).head, head);
  assert.equal(reads, 5);
  changeRepo = true;
  assert.match((await submit('start 42')).text, /后台/);
  assert.match((await hooks.done).result, /工作区或仓库已变化/);
  assert.equal(reads, 6);
  assert.equal(dispatched, 0);
});

test('skill sharing is opt-in and bounded to allowed paths', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'sample'));
  writeFileSync(join(dir, 'sample', 'SKILL.md'), 'Test skill');
  const policy = permissions(join(dir, 'missing.json'));
  assert.equal(policy.publish, false);
  assert.match(sharedSkill('dsh-codex-workflow', policy.skills).instructions, /codex_reviews/);
  assert.throws(() => sharedSkill('sample', policy.skills, [dir]));
  assert.throws(() => sharedSkill('../sample', ['../sample'], [dir]));
  assert.equal(sharedSkill('sample', ['sample'], [dir]).instructions, 'Test skill');
});

test('MCP limits calls to a single dsh agent and fixed arguments, with per-run authentication', async t => {
  const agent = {};
  const calls = [];
  const tools = capabilities({ tools: { execute: async batch => {
    assert.equal(batch.agent, agent);
    calls.push(batch.calls[0]);
    return { results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }] };
  } } }, agent, { skills: ['dsh-codex-workflow'], tools: [{ name: 'sample', description: 'Read version', arguments: { id: 7 } }] });
  const bridge = await openBridge(tools);
  t.after(bridge.close);
  const { DSHCW_MCP_PORT: port, DSHCW_MCP_TOKEN: secret } = bridge.env;
  assert.ok(!bridgeOptions(bridge.env).join(' ').includes(secret));
  assert.deepEqual(bridgeOptions({}), []);
  assert.throws(() => bridgeOptions({ ...bridge.env, DSHCW_MCP_PORT: 'example.org' }));
  async function send(method, params, headers = {}) {
    return fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST', headers: { authorization: 'Bearer ' + secret, ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  }
  assert.equal((await send('initialize', {}, { authorization: 'bad' })).status, 403);
  assert.equal((await send('initialize', {}, { origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await (await send('initialize')).json()).result.serverInfo.name, 'dsh-codex');
  assert.equal((await (await send('tools/list')).json()).result.tools.length, 3);
  const invoke = async (name, args) => (await send('tools/call', { name, arguments: args })).json();
  assert.ok((await invoke('codex_workflow', { action: 'run' })).error);
  assert.ok((await invoke('codex_cached_reviews', { mode: 'watch' })).error);
  assert.ok((await invoke('dsh_sample', { id: 100 })).error);
  assert.equal(calls.length, 0);
  assert.equal((await invoke('codex_cached_reviews', { pr: 101 })).result.content[0].text, 'ok');
  assert.deepEqual(JSON.parse(calls[0].arguments), { mode: 'cached', pr: 101 });
  await invoke('dsh_sample', {});
  assert.deepEqual(JSON.parse(calls[1].arguments), { id: 7 });
});
