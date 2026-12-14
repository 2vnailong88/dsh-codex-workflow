import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cycle, cycleState, receipt, statusText } from './cycle.mjs';
import { commands } from './command.mjs';
import { options } from './settings.mjs';
import { projectDocument } from './guidance.mjs';
import { codex, validateAssessment } from './subagent.mjs';
import { requestText } from './mentions.mjs';

const sha = ch => ch.repeat(40);
const repository = 'example/project';
const pr = (head = sha('a'), verdict = 'waiting') => ({
  repository, number: 2, head, author: 'alice', branch: 'topic', base: 'main', url: 'https://example.org/2',
  committed: '2026-12-01T00:00:00Z', notes: verdict === 'findings' ? [{ id: 'review' }] : [],
  receipt: { verdict, requested: false },
});
const bot = { login: 'chatgpt-codex-connector[bot]', type: 'Bot' };
const message = (head, change = {}) => ({ user: bot, updated_at: '2026-12-01T00:00:02Z',
  body: '<!-- codex-review-state:v1 ' + JSON.stringify({ code_review: {
    status: 'completed', commit_sha: head, has_any_findings: false, has_unresolved_findings: false, ...change,
  } }) + ' -->' });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test('only an explicit current clean connector receipt ends review, never an empty list or stale review', () => {
  const current = pr(), clean = message(current.head);
  for (const item of [null, { ...clean, user: { ...bot, type: 'User' } }, message(sha('b')),
    message(current.head, { status: 'running' }), message(current.head, { has_any_findings: true }),
    message(current.head, { has_unresolved_findings: true }), { ...clean, body: 'Looks good' }]) {
    assert.equal(receipt(current, item ? [item] : []).verdict, 'waiting');
  }
  assert.equal(receipt(current, [clean]).verdict, 'clean');
  assert.equal(receipt(pr(current.head, 'findings'), [clean]).verdict, 'findings');
  const manual = { user: { login: 'alice', type: 'User' }, body: '@codex review', created_at: current.committed };
  assert.equal(receipt(current, [manual]).requested, true);
  assert.equal(receipt(current, [{ ...manual, created_at: '2024-01-01T00:00:00Z' }]).requested, false);
  assert.equal(requestText('@codex review\n\n<!-- dsh-codex-review-request:v1:sha -->', 'codex'), null);
});

function fixture(t) {
  const dir = scratch(t), initial = pr(), ctrl = new AbortController();
  const state = { live: initial, posts: [], docs: [], time: 0 };
  const job = { initial, dir, cfg: { ...options(), root: dir, repository }, signal: ctrl.signal,
    read: async () => state.live, now: () => state.time, delay: async ms => { state.time += ms; },
    post: async target => { state.posts.push(target.head); return 'request'; },
    fix: async ({ iteration }) => {
      state.docs.push(iteration.document?.text);
      const next = state.live.head === sha('a') ? sha('b') : sha('c');
      state.live = pr(next);
      return { phase: 'pushed', sha: next, url: 'commit/' + next,
        report: { summary: 'fixed', tests: 'passed', decisions: [{ choice: 'partial', id: 'R', reason: 'scope' }] } };
    } };
  return { state, job, ctrl };
}

test('start requests each head once, reads full updated project text each round, waits after push and returns to dsh', async t => {
  const { state, job } = fixture(t);
  const first = '文档'.repeat(20000) + ' END';
  const path = join(job.dir, 'guide.md');
  writeFileSync(path, first);
  job.cfg.projectFile = JSON.stringify({ [repository]: 'guide.md' });
  job.delay = async () => {
    if (state.live.head === sha('b')) writeFileSync(path, 'Updated');
    state.live = pr(state.live.head, state.live.head === sha('c') ? 'clean' : 'findings');
  };
  const result = await cycle(job);
  assert.equal(result.phase, 'clean');
  assert.equal(result.rounds.length, 2);
  assert.deepEqual(state.posts, [sha('a'), sha('b'), sha('c')]);
  assert.deepEqual(state.docs, [first, 'Updated']);
  assert.match(statusText(result), /人工审查/);
  assert.match(statusText(result), /部分采纳/);
  assert.ok(!JSON.stringify(cycleState(job.dir)).includes(first));
  assert.equal((await cycle({ ...job, initial: state.live })).rounds.length, 2);
  assert.equal(state.posts.length, 3);
});

test('failed POST is not replayed, timeout, external update, limit, stop and rejected findings never produce clean', async t => {
  const { job, state } = fixture(t);
  job.post = async () => { state.posts.push(1); throw Error('response lost'); };
  assert.equal((await cycle(job)).phase, 'error');
  job.delay = async () => { state.time += 3600000; };
  assert.equal((await cycle(job)).phase, 'stopped');
  assert.equal(state.posts.length, 1);
  state.live = pr(sha('b'));
  assert.equal((await cycle(job)).phase, 'error');
  for (const mode of ['stop', 'limit', 'reject', 'existing', 'already requested']) {
    const { job, state, ctrl } = fixture(t);
    job.firstRequest = mode !== 'existing';
    if (mode === 'already requested') state.live.receipt.requested = true;
    job.cfg.maxRounds = 1;
    job.delay = async () => {
      if (mode === 'stop') ctrl.abort();
      state.live = pr(state.live.head, 'findings');
    };
    if (mode === 'reject') job.fix = async () => ({ phase: 'skipped', report: { decisions: [
      { choice: 'reject', id: 'R', reason: 'unrelated' }] } });
    const result = await cycle(job);
    assert.equal(result.phase, 'stopped');
    if (!job.firstRequest || mode === 'already requested') assert.deepEqual(state.posts, [sha('b')]);
    if (mode === 'reject') assert.match(statusText(result), /unrelated/);
  }
});

test('project file validation fails closed and assessments cover every id', t => {
  const root = scratch(t);
  assert.equal(projectDocument({ root }), null);
  for (const path of ['missing.txt', '.env', 'large.md']) {
    writeFileSync(join(root, 'large.md'), 'x'.repeat(256 * 1024 + 1));
    assert.throws(() => projectDocument({ root, projectFile: path }));
  }
  const assessment = { goal: 'render', projectRules: 'scope', decisions: [{ id: '1', choice: 'partial', reason: 'sample' }] };
  assert.throws(() => validateAssessment(assessment, [{ id: '2' }]));
  validateAssessment(assessment, [{ id: '1' }]);
  assert.throws(() => options({ maxRounds: 0 }));
  const context = { review: { notes: [{ id: '1' }] }, spec: { iteration: { document: { text: 'only-on-stdin' } } } };
  codex('assess', mkdtempSync(join(root, 'checkout-')), 'Review', context, (_, args, opt) => {
    const arg = name => args[args.indexOf(name) + 1];
    assert.equal(arg('--sandbox'), 'read-only');
    assert.ok(args.some(x => x.startsWith('developer_instructions=')));
    assert.ok(!args.join(' ').includes('only-on-stdin'));
    assert.ok(opt.input.includes('only-on-stdin'));
    writeFileSync(arg('--output-last-message'), JSON.stringify(assessment));
    return '';
  });
});

test('direct slash starts once from session context and reports a clean head without any confirmation prompt', async t => {
  const old = process.env.DSH_RUNS_DIR;
  process.env.DSH_RUNS_DIR = scratch(t);
  t.after(() => { if (old === undefined) delete process.env.DSH_RUNS_DIR; else process.env.DSH_RUNS_DIR = old; });
  const current = pr(sha('a'), 'clean');
  const cmd = commands({ resolve: () => ({ ...options(), repository }), branchPR: async () => [2],
    read: async (repo, number) => {
    assert.equal(repo, repository); assert.equal(number, 2); return current;
  }, executeJob: () => assert.fail('no new commit') });
  let notice;
  const invoke = (rawInput, text = 'PR #2') => cmd.definition.handler({ rawInput, signal: new AbortController().signal,
    agent: { status: 'idle', followup: message => notice.resolve(message), inject: () => assert.fail(),
      session: { id: 'demo', readonlyView: () => ({ seq: 1, readEvents: () => [
      { type: 'user/message', data: { source: 'user', content: [{ type: 'text', text }] } }] }) } } });
  for (const [input, text] of [[''], ['start'], ['start #2'], ['start', 'new PR']]) {
    notice = Promise.withResolvers();
    assert.match((await invoke(input, text)).text, /后台/);
    const result = await notice.promise;
    assert.equal(result.source.form, 'notice');
    assert.match(result.content[0].text, /人工审查/);
  }
  assert.match((await invoke('start', '#1 #2')).text, /没有唯一/);
  assert.match((await invoke('status')).text, /人工审查/);
  cmd.close();
});

test('background command releases the composer before GitHub, survives UI abort and supports stop', async () => {
  let hooks, started = 0, running;
  const request = new AbortController();
  const cmd = commands({
    resolve: () => ({ ...options(), repository }),
    jobs: () => ({ start(spec) {
      assert.equal(spec.owner, 'first');
      started++;
      hooks = spec.run();
      return 'job';
    } }),
    read: async (_, number, signal) => {
      running = signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  const invoke = (rawInput, signal = new AbortController().signal) => cmd.definition.handler({
    rawInput, signal, agent: { session: { id: 'first', readonlyView: () => ({ seq: 0, readEvents: () => [] }) } },
  });
  assert.match((await invoke('start 42', request.signal)).text, /后台/);
  request.abort();
  assert.match((await invoke('status')).text, /#42/);
  assert.equal(running.aborted, false);
  assert.equal((await invoke('start 42')).kind, 'error');
  assert.equal(started, 1);
  assert.match((await invoke('stop')).text, /停止/);
  assert.equal((await hooks.done).status, 'killed');
  assert.match((await invoke('status')).text, /取消/);
  cmd.close();
});

test('a preset without a job controller delivers a failure notice to the busy original session', async () => {
  const notice = Promise.withResolvers();
  const cmd = commands({
    resolve: () => ({ ...options(), repository }),
    jobs: () => ({ start() { throw Object.assign(Error('unavailable'), { code: 'JOB_CONTROLLER_UNAVAILABLE' }); } }),
    read: async () => { throw Error('GitHub read failed'); },
  });
  const agent = { status: 'running', followup: () => assert.fail(), inject: notice.resolve,
    session: { id: 'original', readonlyView: () => ({ seq: 0, readEvents: () => [] }) } };
  const result = await cmd.definition.handler({ agent, signal: new AbortController().signal, rawInput: 'start 42' });
  assert.match(result.text, /后台/);
  assert.match((await notice.promise).content[0].text, /#42.*GitHub read failed/);
  cmd.close();
});
