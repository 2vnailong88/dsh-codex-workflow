import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { candidates, commands, conversation } from './command.mjs';
import { openBridge } from './bridge.mjs';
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
  let time = 0;
  const cmd = commands({ resolve: () => cfg, read: async () => target, now: () => time,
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
  assert.match(pushed.text, /Gradle OK/);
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

test('missing MCP fetch, resolved review, changed head and cancellation all prevent publication', async t => {
  for (const reason of ['skipped', 'resolved', 'moved', 'aborted']) {
    let current = target;
    const ctrl = new AbortController();
    let pushes = 0;
    await assert.rejects(revise({ dir: scratch(t), target, signal: ctrl.signal, read: async () => current,
      executeJob: async (job, tool) => {
        if (job.phase === 'push') { pushes++; return { sha: 'bad' }; }
        if (reason !== 'skipped') await tool.call('github_review_notes');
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

test('existing PR round trip with real Git and MCP, simulated Codex and GitHub, interrupted push and replay', async t => {
  const root = scratch(t), dir = scratch(t), remote = join(root, 'remote.git');
  for (const [key, value] of Object.entries({ GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.org', GIT_COMMITTER_EMAIL: 'test@example.org', GIT_CONFIG_GLOBAL: join(root, 'empty') })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  const git = (...args) => run('git', args, { cwd: root }).trim();
  git('init', '-b', 'main');
  writeFileSync(join(root, 'file.txt'), 'blue\n');
  git('add', '.');
  git('commit', '-m', 'Initial');
  git('switch', '-c', 'feature/render');
  git('clone', '--bare', '.', remote);
  const original = git('rev-parse', 'HEAD');
  const target = notes(page(original));
  let edits = 0, pushes = 0;
  const job = { target, dir, iteration: { document: { text: 'Always preserve colors' }, round: 1 },
    session: [{ role: 'user', text: 'Preserve colors' }], read: async () => target,
    async executeJob(input, tool) {
      if (input.phase === 'push') {
        const result = await worker(input, dir, remote);
        if (++pushes === 1) throw Error('lost push response');
        return result;
      }
      const bridge = await openBridge(tool);
      const { DSHCW_MCP_PORT: port, DSHCW_MCP_TOKEN: token } = bridge.env;
      try {
        const request = async args => (await fetch('http://127.0.0.1:' + port + '/mcp', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
            params: { name: 'github_review_notes', arguments: args } }) })).json();
        assert.ok((await request({ pr: 999 })).error);
        assert.equal(tool.fetched(), false);
        assert.deepEqual(JSON.parse((await request({})).result.content[0].text), target.notes);
      } finally { bridge.close(); }
      return worker(input, dir, remote, (task, cwd, prompt, context) => {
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
          assert.match(prompt, /github_review_notes/);
          assert.deepEqual(context.spec.session, job.session);
          writeFileSync(join(cwd, 'file.txt'), 'red\n');
          return { summary: 'Corrected color', blocked: false };
        }
        assert.equal(task, 'verify');
        assert.match(context.patch, /\+red/);
        return { tests: 'test ok', selfReview: 'checked', passed: true };
      });
    } };
  await assert.rejects(revise(job), /lost push response/);
  const result = await revise(job);
  assert.equal((await revise(job)).sha, result.sha);
  assert.equal(edits, 1);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'feature/render'), result.sha);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'feature/render^'), original);
  assert.equal(git('--git-dir', remote, 'rev-parse', 'main'), original);
  assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'blue\n');
  assert.ok(!readFileSync(join(dir, 'state.json'), 'utf8').includes('Preserve colors'));
});
