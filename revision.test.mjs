import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidates, commands, conversation } from './command.mjs';
import { codex } from './subagent.mjs';
import { parsePages, revise, worker } from './revision.mjs';
import { run } from './runtime.mjs';

const repository = 'example/project';
const head = 'a'.repeat(40);
function page(sha = head) {
  return { data: { viewer: { login: 'maintainer' }, repository: { nameWithOwner: repository,
    defaultBranchRef: { name: 'main' }, pullRequest: { number: 42, title: 'Render', state: 'OPEN',
      author: { login: 'maintainer' }, url: 'https://github.com/' + repository + '/pull/42',
      baseRefName: 'main', headRefName: 'feature/render', headRefOid: sha, headRepository: { nameWithOwner: repository },
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: false, isOutdated: false,
        path: 'file.txt', line: 1, comments: { nodes: [{ id: 'R1', body: 'Correct the color', url: 'https://example.org/1',
          author: { __typename: 'Bot', login: 'chatgpt-codex-connector' }, pullRequestReview: { state: 'COMMENTED', commit: { oid: sha } } }] } }] },
    } } } };
}
const pr = p => p.data.repository.pullRequest;
const notes = p => parsePages(repository, 42, [p]);
const target = notes(page());
const text = text => ({ type: 'text', text });
const user = (s, kind = 'user') => ({ type: 'user/message', data: { source: { kind }, content: [text(s)] } });
const history = [user('inherited #3'), user('injected #5', 'agent-instructions'), user('token=do-not-send'),
  user('Preserve colors'), { type: 'tool/result', data: text('private') },
  { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'hidden' }, text('See #42')] } } }];
const agent = (id, events = history) => ({ session: { id, readonlyView: () => ({
  inheritedEventCount: 1, seq: events.length, readEvents: (start, end) => events.slice(start, end) }) } });
const cfg = { repository, prs: [] };

test('conversation includes only visible current-session text and detects PR candidates conservatively', async () => {
  const context = await conversation(agent('s').session);
  assert.deepEqual(context, [{ role: 'user', text: 'Preserve colors' }, { role: 'assistant', text: 'See #42' }]);
  assert.deepEqual(candidates(context, repository), [42]);
  assert.deepEqual(candidates([text('https://github.com/other/repo/pull/9 PR 42 #43')], repository), [42, 43]);
  assert.deepEqual(candidates([text('https://github.com/example/project/pull/5')], repository), [5]);
});

test('only unresolved current-head Codex threads on your open same-repo PR qualify', () => {
  assert.equal(target.notes.length, 1);
  for (const patch of [{ state: 'CLOSED' }, { headRefName: 'main' }, { headRefName: 'codex/dsh-job' },
    { author: { login: 'other' } }, { headRepository: null }, { number: 9 }]) {
    const p = page();
    Object.assign(pr(p), patch);
    assert.throws(() => notes(p));
  }
  for (const change of [t => t.isResolved = true, t => t.isOutdated = true,
    t => t.comments.nodes[0].pullRequestReview.commit.oid = 'b'.repeat(40),
    t => t.comments.nodes[0].author.login = 'other', t => t.comments.nodes[0].author.__typename = 'User',
    t => t.comments.nodes[0].pullRequestReview.state = 'DISMISSED']) {
    const p = page();
    change(pr(p).reviewThreads.nodes[0]);
    assert.equal(notes(p).notes.length, 0);
  }
  assert.throws(() => parsePages(repository, 42, [page(), page('b'.repeat(40))]));
});

test('slash command and model preparation share one session-specific, expiring single-use confirmation', async () => {
  const calls = [];
  let time = 0, hooks;
  const cmd = commands({ jobs: () => ({ start(spec) { hooks = spec.run(); return 'job'; } }), resolve: () => cfg, read: async () => target, now: () => time,
    run: async job => { calls.push(job); return { number: 42, url: 'link', sha: head, report: {
      selfReview: 'ok', tests: 'Gradle OK', summary: 'color' } }; } });
  const submit = (rawInput, who = agent('current')) => cmd.definition.handler({
    rawInput, agent: who, signal: new AbortController().signal });
  assert.equal(cmd.definition.name, 'codex-workflow');
  const empty = await submit('preview', agent('other', [user('skip'), user('PR 4 #5')]));
  assert.match(empty.text, /多个/);
  const preview = await submit('preview');
  assert.match(preview.text, /#42/);
  const confirm = preview.text.split('/codex-workflow ').at(-1);
  assert.equal((await submit(confirm, agent('other'))).kind, 'error');
  assert.equal((await submit(confirm.replace('42', '43'))).kind, 'error');
  time += 601000;
  assert.equal((await submit(confirm)).kind, 'error');
  await submit('42');
  await submit('cancel');
  assert.equal(calls.length, 0);
  const plan = await cmd.prepare(agent('current'), cfg, 42);
  const action = plan.command.slice('/codex-workflow '.length);
  const pushed = await submit(action);
  assert.match(pushed.text, /后台/);
  assert.match((await hooks.done).result, /Gradle OK/);
  assert.equal((await submit(action)).kind, 'error');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].session[0].text, 'Preserve colors');
  cmd.close();
});

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'existing-pr-'));
  t.after(() => rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));
  return dir;
}

test('missing or stale review input cannot start a revision', async t => {
  const dir = scratch(t);
  await assert.rejects(worker({ phase: 'edit', target, iteration: {}, notes: [] }, dir), /Missing review/);
  const changed = page();
  pr(changed).reviewThreads.nodes[0].comments.nodes[0].body = 'Different request';
  await assert.rejects(revise({ dir, target, read: async () => notes(changed),
    executeJob: () => assert.fail('stale snapshot') }), /变化/);
});

test('Codex block reason reaches the operator without exposing credentials', t => {
  const dir = mkdtempSync(join(scratch(t), 'checkout-'));
  function blocked(summary) {
    codex('edit', dir, 'Edit', { review: { notes: target.notes } }, (_, args) => {
      writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({ blocked: true, summary }));
    });
  }
  assert.throws(() => blocked('Approval\nunavailable'), /Implementation blocked. Approval unavailable/);
  assert.throws(() => blocked('token=private'), error => !error.message.includes('private'));
  assert.throws(() => codex('verify', dir, 'Verify', {}, (_, args) => {
    writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
      passed: false, tests: 'Invalid JAVA_HOME', selfReview: 'ok' }));
  }), /Invalid JAVA_HOME/);
});

test('resolved review, changed head and cancellation all prevent publication', async t => {
  for (const reason of ['resolved', 'moved', 'aborted']) {
    let current = target;
    const ctrl = new AbortController();
    let pushes = 0;
    await assert.rejects(revise({ dir: scratch(t), target, signal: ctrl.signal, read: async () => current,
      executeJob: async job => {
        if (job.phase === 'push') { pushes++; return { sha: 'bad' }; }
        if (reason === 'resolved') {
          const p = page();
          pr(p).reviewThreads.nodes[0].isResolved = true;
          current = notes(p);
        }
        if (reason === 'moved') current = notes(page('b'.repeat(40)));
        if (reason === 'aborted') ctrl.abort();
        return { sha: 'test' };
      } }));
    assert.equal(pushes, 0);
  }
});

test('existing PR round trip with real Git, stdin review, simulated CLI and GitHub, interrupted push and replay', async t => {
  const root = scratch(t), dir = scratch(t), remote = join(root, 'remote.git');
  for (const [key, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.org', GIT_COMMITTER_EMAIL: 'test@example.org', GIT_CONFIG_GLOBAL: join(root, 'empty') })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  // A parent connection for managed jobs must never enter this workflow.
  const oldPort = process.env.DSHCW_MCP_PORT;
  process.env.DSHCW_MCP_PORT = 'invalid';
  t.after(() => {
    if (oldPort === undefined) delete process.env.DSHCW_MCP_PORT;
    else process.env.DSHCW_MCP_PORT = oldPort;
  });
  const git = (...args) => run('git', args, { cwd: root }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(root, 'file.txt'), 'blue\n');
  git('add', '.');
  git('commit', '-m', 'Initial');
  git('switch', '-c', 'feature/render');
  writeFileSync(join(root, 'file.txt'), 'green\n');
  writeFileSync(join(root, 'unrelated.txt'), 'unrelated change\n');
  git('add', '.');
  git('commit', '-m', 'Render');
  git('clone', '--bare', '.', remote);
  const original = git('rev-parse', 'HEAD');
  const target = notes(page(original));
  let edits = 0, pushes = 0, verifies = 0;
  const job = { target, dir, iteration: { document: { text: 'Always preserve colors' }, round: 1 },
    session: [{ role: 'user', text: 'Preserve colors' }], read: async () => target,
    async executeJob(input) {
      assert.equal(arguments.length, 1);
      if (input.phase === 'push') {
        const result = await worker(input, dir, remote);
        if (++pushes === 1) throw Error('lost push response');
        return result;
      }
      assert.deepEqual(input.notes, target.notes);
      return worker(input, dir, remote, (task, cwd, prompt, context) => codex(task, cwd, prompt, context,
        (cmd, args, options) => {
          assert.equal(cmd, 'codex');
          assert.equal(args.includes('windows.sandbox="elevated"'), process.platform === 'win32');
          assert.equal(args[args.indexOf('--sandbox') + 1], task === 'assess' ? 'read-only' : 'workspace-write');
          assert.equal(args[args.indexOf('--ask-for-approval') + 1], 'never');
          assert.ok(!args.some(a => a.includes('mcp_servers')));
          assert.equal(options.env.DSHCW_MCP_TOKEN, undefined);
          assert.doesNotMatch(options.input, /github_review_notes/);
          assert.match(options.input, /review\.notes/);
          const data = JSON.parse(options.input.split('\n').at(-1));
          assert.deepEqual(data.review.notes, target.notes);
          assert.equal(data.head, original);
          assert.match(data.diff, /\+green/);
          assert.doesNotMatch(data.diff, /unrelated/);
          const result = simulate(task, cwd, data);
          writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify(result));
          return JSON.stringify({ type: 'item.completed', item: { type: 'command_execution',
            command: 'sh gradlew build --no-daemon --offline', status: 'completed',
            exit_code: 0, aggregated_output: verifies >= 2 ? '> Task :pixelChecks\nBUILD SUCCESSFUL' : 'BUILD SUCCESSFUL' } });
        }));

      function simulate(task, cwd, context) {
        if (task === 'assess') {
          assert.equal(context.spec.pr, 42);
          assert.equal(context.spec.iteration.document.text, 'Always preserve colors');
          assert.deepEqual(context.review.notes, target.notes);
          return { goal: 'render', projectRules: 'preserve colors',
            decisions: [{ id: 'R1', choice: 'accept', reason: 'wrong color' }] };
        }
        if (task === 'edit') {
          assert.equal(context.assessment.decisions[0].choice, 'accept');
          edits++;
          assert.deepEqual(context.spec.session, job.session);
          if (edits === 1) {
            writeFileSync(join(cwd, 'file.txt'), 'red\n');
            writeFileSync(join(cwd, 'PixelTest.java'), 'class PixelTest { public static void main(String[] args) {} }\n');
          } else {
            assert.match(context.summary, /Corrected/);
            if (edits === 2) {
              writeFileSync(join(cwd, 'build.gradle'), "check.dependsOn 'pixelChecks'\n");
            } else {
              assert.match(context.failure, /nested viewport/);
              assert.match(context.failure, /pixel 150,150/);
              writeFileSync(join(cwd, 'file.txt'), 'red ' + edits + '\n');
            }
          }
          return { summary: 'Corrected color', blocked: false };
        }
        assert.equal(task, 'verify');
        assert.match(context.patch, /\+red/);
        verifies++;
        if (verifies === 2 || verifies === 3) {
          return { passed: false, selfReview: 'details '.repeat(60) + 'nested viewport',
            tests: 'pixel 150,150 should be transparent', regressionTasks: [':pixelChecks'] };
        }
        if (verifies === 4) assert.match(context.failure, /pixel 150,150/);
        return { tests: 'test ok', selfReview: 'checked', passed: true, regressionTasks: [':pixelChecks'] };
      }
    } };
  await assert.rejects(revise(job), /lost push response/);
  const result = await revise(job);
  assert.equal((await revise(job)).sha, result.sha);
  assert.equal(edits, 4);
  assert.equal(verifies, 4);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'feature/render'), result.sha);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'feature/render^'), original);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'main'), git('rev-parse', 'main'));
  assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'green\n');
  assert.ok(!readFileSync(join(dir, 'state.json'), 'utf8').includes('Preserve colors'));
});
