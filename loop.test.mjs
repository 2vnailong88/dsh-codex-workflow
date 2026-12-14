import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { coordinate, decide } from './coordinator.mjs';
import { locked, main, saveState } from './dsh.mjs';
import { branchFor, feedback, github, marker, reviewMarker } from './github.mjs';
import { reviewPayload, reviewPrompt, reviewStep } from './review.mjs';
import { config, retryRead, run } from './runtime.mjs';
import { buildSucceeded, codex, standaloneTests, subagent, verifyCheckout } from './subagent.mjs';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

const author = 'test-author';
const key = 'test-key';
const spec = { title: 'Fix reconnect', prompt: 'Reconnect once.', acceptance: ['One retry'], questions: [] };
const repository = { full_name: config.repository };
const issue = { number: 1, user: { login: author }, state: 'open', body: marker(key) };
const pull = sha => ({
  ...issue, number: 2, base: { ref: config.base }, changed_files: 1, additions: 1, deletions: 1,
  head: { repo: repository, ref: branchFor(key), sha },
});
const submitted = (sha, state = 'APPROVED') => ({
  id: 10, user: { login: 'github-actions[bot]' }, submitted_at: '2026-01-01',
  body: reviewMarker(sha) + '\nTest feedback', commit_id: sha, state,
});
const buildEvent = {
  type: 'item.completed',
  item: { type: 'command_execution', exit_code: 0, status: 'completed',
    command: 'powershell.exe -Command ".\\gradlew.bat build --no-daemon --offline"',
    aggregated_output: 'BUILD SUCCESSFUL in 9s' },
};

test('real Git round trip with interrupted issue, push and PR, revision and approval', async t => {
  const dir = scratch(t);
  const remote = join(dir, 'origin.git');
  const git = (...args) => run('git', args, { cwd: dir }).trim();
  for (const [name, value] of Object.entries({
    GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.org',
    GIT_COMMITTER_EMAIL: 'test@example.org', GIT_CONFIG_GLOBAL: join(dir, 'no-user-config'),
  })) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
  }
  git('init', '-b', config.base);
  writeFileSync(join(dir, 'retry.txt'), 'zero\n');
  git('add', 'retry.txt');
  git('commit', '-m', 'Initial');
  git('clone', '--bare', '.', remote);
  const remoteGit = (...args) => git('--git-dir', remote, ...args);
  const head = () => remoteGit('rev-parse', branchFor(key));
  const posted = [];
  const created = {};
  const tasks = [];
  const decisions = [];

  // Exercise the actual gh adapter, including paginated review reads.
  const api = github((cmd, args, { input }) => {
    assert.equal(cmd, 'gh');
    const path = args[3].replace('repos/' + config.repository + '/', '').split('?')[0];
    const body = input && JSON.parse(input);
    if (path === 'issues' || path === 'pulls') {
      if (!body) return JSON.stringify([[], created[path] ? [created[path]] : []]);
      assert.equal(created[path], undefined);
      assert.match(body.body, /One retry/);
      if (path === 'pulls') {
        assert.equal(body.draft, true);
        assert.match(body.body, /Closes #1/);
        assert.equal(body.head, branchFor(key));
      }
      created[path] = { ...(path === 'issues' ? issue : pull(head())), body: body.body };
      throw new Error('lost ' + path + ' response');
    }
    if (path === 'issues/1') return JSON.stringify(created.issues);
    if (path === 'pulls/2') {
      if (args.includes('--header')) return remoteGit('diff', config.base + '...' + head());
      return JSON.stringify({ ...created.pulls, head: pull(head()).head });
    }
    assert.equal(path, 'pulls/2/reviews');
    if (!body) return JSON.stringify([[], posted]);
    assert.equal(body.commit_id, head());
    const review = { ...submitted(head(), body.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED'),
      id: posted.length + 1, body: body.body };
    posted.push(review);
    return JSON.stringify(review);
  });

  const worker = subagent(dir, (task, cwd, instructions, context) => {
    tasks.push(task);
    return codex(task, cwd, instructions, context, (cmd, args, options) => {
      assert.equal(cmd, 'codex');
      assert.equal(args.at(-1), '-');
      assert.equal(args[args.indexOf('--sandbox') + 1], task === 'draft' ? 'read-only' : 'workspace-write');
      assert.ok(options.input.includes('Reconnect once'));
      let result = spec;
      if (task === 'edit') {
        if (context.review) {
          assert.match(context.diff, /\+two/);
          assert.match(context.review.comments, /retry twice/);
        }
        writeFileSync(join(cwd, 'retry.txt'), context.review ? 'one\n' : 'two\n');
        result = { summary: 'Updated retry count', blocked: false };
      }
      if (task === 'verify') result = { selfReview: 'Checked', tests: 'Gradle passed', passed: true };
      writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(result));
      return JSON.stringify(buildEvent);
    });
  }, remote);

  const push = worker.push;
  let interrupted = false;
  worker.push = async state => {
    await push(state);
    if (!interrupted) {
      interrupted = true;
      throw new Error('lost push response');
    }
  };

  // Simulate the Actions trigger on each new head, including duplicate delivery.
  const router = { ...api, async reviews(number) {
    const pr = await api.getPull(number);
    const event = { pull_request: pr, repository };
    const prompt = await reviewStep('prepare', event, author, api);
    if (prompt) {
      assert.match(prompt, /One retry/);
      assert.match(prompt, /diff --git/);
      const result = posted.length ? { verdict: 'APPROVE', summary: 'Fixed', findings: [] }
        : { verdict: 'REQUEST_CHANGES', summary: 'Off by one', findings: ['Do not retry twice'] };
      for (let i = 0; i < 2; i++) await reviewStep('post', event, author, api, JSON.stringify(result));
    }
    return api.reviews(number);
  } };
  const save = state => saveState(dir, state);
  const read = () => JSON.parse(readFileSync(join(dir, 'state.json')));
  const start = () => coordinate(read(), {
    worker, api: router, save, delay: () => assert.fail('Unexpected wait'),
    ask: packet => decide(dir, packet, (cmd, args, options) => {
      assert.ok(args.includes('read-only'));
      assert.ok(options.input.includes('Reconnect once'));
      decisions.push(packet.allowed[0]);
      return JSON.stringify({ action: packet.allowed[0], reason: 'In scope' });
    }),
  });
  save({ key, author, phase: 'start', goal: 'Reconnect once', history: [], revisions: 0 });
  for (const operation of ['issues', 'push', 'pulls']) {
    await assert.rejects(start, new RegExp('lost ' + operation + ' response'));
  }
  await start();
  await start();
  assert.equal(read().phase, 'approved');
  assert.equal(read().revisions, 1);
  assert.equal(posted.length, 2);
  assert.equal(remoteGit('rev-list', '--count', config.base + '..' + head()), '2');
  assert.equal(remoteGit('show', head() + ':retry.txt'), 'one');
  assert.deepEqual(tasks, ['draft', 'edit', 'verify', 'edit', 'verify']);
  assert.deepEqual(decisions, ['draft', 'implement', 'revise', 'finish']);
});

test('reviewer skips old commits and rejects untrusted or incomplete inputs', async () => {
  const event = { repository, pull_request: pull('aaa') };
  const api = { getPull: () => pull('bbb') };
  assert.equal(await reviewStep('post', event, author, api), undefined);
  await assert.rejects(reviewStep('prepare', event, 'stranger', api), /Unexpected PR source/);
  event.pull_request.head.repo = { full_name: 'fork/repo' };
  await assert.rejects(reviewStep('prepare', event, author, api), /repository/);
  assert.throws(() => reviewPrompt(pull('aaa'), 'diff --git a b\nBinary files a and b differ'), /Binary/);
  assert.throws(() => reviewPrompt({ changed_files: 2 }, 'diff --git a b'), /Incomplete/);
  assert.throws(() => reviewPrompt(pull('aaa'), 'diff --git a b\n@@ -1 +1 @@\n-old'), /Incomplete/);
  assert.throws(() => reviewPayload({ verdict: 'APPROVE', summary: 'ok', findings: ['fix me'] }, 'aaa'),
    /Inconsistent/);
});

test('feedback requires the trusted bot, matching head and submitted verdict', () => {
  const good = submitted('head');
  const invalid = [
    submitted('old'), { ...good, user: { login: 'stranger' } }, { ...good, body: '👍' },
    { ...good, submitted_at: null }, { ...good, state: 'COMMENTED' },
    { ...good, body: reviewMarker('different') }, { ...good, state: 'DISMISSED' },
  ];
  for (const review of invalid) assert.equal(feedback([review], 'head'), null);
  assert.equal(feedback([good, submitted('old')], 'head').verdict, 'APPROVED');
  assert.equal(feedback([good, { ...good, state: 'DISMISSED' }], 'head'), null);
});

function waiting() {
  return { key, author, phase: 'wait', pr: 2, issue: 1, revisions: 0, head: 'head', history: [] };
}

test('dsh sees the last review at the cap and may stop earlier', async () => {
  for (const revisions of [0, config.maxRevisions]) {
    const state = { ...waiting(), revisions };
    await coordinate(state, {
      api: { reviews: () => [submitted('head', 'CHANGES_REQUESTED')], getPull: () => pull('head') },
      worker: { diff: () => 'patch' }, save() {},
      ask(packet) {
        assert.equal(packet.review.comments, 'Test feedback');
        assert.equal(packet.allowed.includes('revise'), revisions === 0);
        return { action: 'stop', reason: 'Enough' };
      },
    });
    assert.equal(state.phase, 'stopped');
    assert.equal(state.history.length, 1);
  }
});

test('timeout is resumable, and a moving PR head cannot be approved', async () => {
  let time = 0;
  const state = waiting();
  const api = { reviews: () => [], getPull: () => pull('head') };
  const env = { now: () => time, delay: ms => { time += ms; }, api, worker: { diff: () => 'patch' },
    policy: { ...config, reviewTimeoutSeconds: 1 }, save() {} };
  await assert.rejects(coordinate(state, env), /timed out/);
  assert.equal(time, 1000);
  assert.equal(state.phase, 'wait');
  api.reviews = () => [submitted('head')];
  await assert.rejects(coordinate(state, { ...env, ask() {
    api.getPull = () => pull('changed');
    return { action: 'finish', reason: 'Clean' };
  } }), /head changed/);
  assert.equal(state.phase, 'wait');
});

test('no blind replay of an uncertain POST, no delegation on operator stop', async () => {
  const state = { key, author, phase: 'issue', creating: 'issues' };
  const env = { api: { find: () => null, create: () => assert.fail('duplicate POST') }, save() {} };
  await assert.rejects(coordinate(state, env), /Uncertain/);
  await coordinate(state, { ...env, stopping: () => true });
  assert.equal(state.phase, 'stopped');
});

test('only a definitive API rejection clears the create intent', async () => {
  for (const status of [403, 422, 500]) {
    const state = { key, author, phase: 'issue' };
    const api = { find: () => null, create: () => { throw new Error('gh: error (HTTP ' + status + ')'); } };
    await assert.rejects(coordinate(state, { api, save() {} }), /gh: error/);
    assert.equal(state.creating, status === 500 ? 'issues' : null);
  }
});

test('draft questions pause before publishing, dsh cannot select an arbitrary action', async () => {
  const state = { key, author, phase: 'start' };
  await coordinate(state, {
    worker: { draft: () => ({ spec: { ...spec, questions: ['How many?'] } }) },
    ask: () => ({ action: 'draft', reason: 'Ready' }), save() {},
  });
  assert.equal(state.phase, 'clarify');
  assert.throws(() => decide('.', { allowed: ['stop'] }, () => '{"action":"push","reason":"please"}'),
    /Invalid dsh/);
});

test('one local writer per key, terminal run is immutable and needs no GitHub calls', async t => {
  const dir = scratch(t);
  await locked(dir, () => assert.rejects(locked(dir, () => assert.fail('second owner')), /locked/));
  const original = process.env.DSH_RUNS_DIR;
  process.env.DSH_RUNS_DIR = dir;
  t.after(() => {
    if (original === undefined) delete process.env.DSH_RUNS_DIR; else process.env.DSH_RUNS_DIR = original;
  });
  const args = ['run', key, 'original'];
  await assert.rejects(main(['run', '../oops', 'goal'], {}), /Keys use/);
  await assert.rejects(main(args, { author: () => { throw new Error('offline'); } }), /offline|Gradle|JAVA_HOME/);
  saveState(join(dir, config.repository, key), {
    ...waiting(), phase: 'approved', repository: config.repository, base: config.base, request: args[2],
  });
  await main(args, {}, output => assert.equal(output.phase, 'approved'));
  await assert.rejects(main(['run', key, 'different'], {}), /different request/);
});

test('check successful Gradle execution and bound transient read retries', async () => {
  assert.equal(buildSucceeded(JSON.stringify(buildEvent)), true);
  const windows = String.raw`"C:\\Program Files\\PowerShell\\pwsh.exe" -Command ".\\gradlew.bat build --no-daemon --offline"`;
  assert.equal(buildSucceeded(JSON.stringify({ ...buildEvent, item: { ...buildEvent.item, command: windows } })), true);
  for (const change of [{ command: 'echo "sh gradlew build --no-daemon --offline"' },
    { command: windows + ' ; echo success' }, { exit_code: 1 }, { command: 'echo BUILD SUCCESSFUL' }, { aggregated_output: '' }]) {
    assert.equal(buildSucceeded(JSON.stringify({ ...buildEvent, item: { ...buildEvent.item, ...change } })), false);
  }
  const sleeps = [];
  await assert.rejects(retryRead(() => { throw new Error('HTTP 502'); }, 3, ms => sleeps.push(ms)));
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
  await assert.rejects(retryRead(() => { throw new Error('HTTP 403'); }, 3, () => assert.fail('retry')));
});

test('standalone regression checks require executed tasks on the last successful build', () => {
  const patch = '+++ b/src/regression/java/a/Sample.java\n+public static void main(String[] args) {}';
  assert.deepEqual(standaloneTests(patch), ['src/regression/java/a/Sample.java']);
  assert.deepEqual(standaloneTests(patch.replace('regression', 'main')), []);
  const event = (suffix, exit_code = 0) => JSON.stringify({ ...buildEvent, item: { ...buildEvent.item,
    exit_code, aggregated_output: '> Task :test NO-SOURCE\r\n> Task :pixelChecks' + suffix + '\r\nBUILD SUCCESSFUL' } });
  assert.equal(buildSucceeded(event(''), [':pixelChecks']), true);
  for (const suffix of [' SKIPPED', ' NO-SOURCE', ' UP-TO-DATE', ' FAILED', 'Other']) {
    assert.equal(buildSucceeded(event(suffix), [':pixelChecks']), false);
  }
  assert.equal(buildSucceeded(event('') + '\n' + event('', 1), [':pixelChecks']), false);
});

test('offline cache misses surface exact dependency coordinates even with a generic model report', t => {
  const cwd = mkdtempSync(join(scratch(t), 'checkout-'));
  assert.throws(() => codex('verify', cwd, 'Verify', {}, (_, args) => {
    writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
      passed: false, tests: 'Failed', selfReview: 'ok' }));
    return JSON.stringify({ ...buildEvent, item: { ...buildEvent.item, exit_code: 1, status: 'failed',
      aggregated_output: 'No cached version of org.example:widget:1.2+3 available for offline mode.' } });
  }), /org\.example:widget:1\.2\+3/);
});

test('verification preserves staged fixes and excludes only opted-in binary outputs', t => {
  const cwd = scratch(t);
  const git = (...args) => run('git', args, { cwd }).trim();
  const write = (file, data) => writeFileSync(join(cwd, file), data);
  git('init', '-b', 'main');
  write('helper.exe', Buffer.from([0, 1]));
  write('code.java', 'original\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-m', 'base');
  const head = git('rev-parse', 'HEAD');
  write('code.java', 'fix\n');
  git('add', '.');
  const tree = git('write-tree');
  const verify = (allowed = ['helper.exe']) => verifyCheckout(cwd, head, tree, allowed);
  write('helper.exe', Buffer.from([0, 2]));
  assert.throws(() => verify([]), /helper.exe/);
  assert.deepEqual(verify(), ['helper.exe']);
  assert.equal(git('diff', '--cached', '--name-only'), 'code.java');
  write('code.java', 'edited\n');
  assert.throws(() => verify(['helper.exe', 'code.java']), /code.java/);
  write('code.java', 'fix\n');
  write('extra', 'unexpected');
  assert.throws(() => verify(), /extra/);
  git('add', '.');
  assert.throws(() => verify(), /Index changed/);
  assert.throws(() => verifyCheckout(cwd, 'wrong', tree), /HEAD changed/);
});
