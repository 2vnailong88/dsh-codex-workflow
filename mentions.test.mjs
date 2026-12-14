import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerFromEvents } from './answer.mjs';
import { Config, options } from './settings.mjs';
import { contextFor, requestText, requests, respond, replyBody } from './mentions.mjs';

const cfg = options({ allowedAuthors: 'Alice:81, bob', pullRequests: '#41，42 41', autoReply: true, listen: true });
const item = { id: 88, body: '@codex review', user: { type: 'User', login: 'Alice', id: 81 },
  created_at: '2026-01-01T00:00:00Z', html_url: 'https://github.com/example/demo/pull/41#issuecomment-88' };
const pr = { number: 41, state: 'open', changed_files: 1, head: { sha: 'a'.repeat(40) } };
const snapshot = { pr, inline: [], discussion: [item], reviews: [] };
const data = { seq: 10, readEvents: async () => [
  { type: 'tool/result', data: { text: 'SECRET' } },
  { type: 'user/message', data: { source: 'user', content: [
    { type: 'text', text: 'SECRET internal planning about retryDelay' },
    { type: 'text', text: 'PR-PUBLIC #41: Exponential backoff' },
    { type: 'text', text: 'PR-PUBLIC #42: SECRET' }] } },
  { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'SECRET' }] } } },
] };

test('volatile settings parse live references, default deny, and reject malformed lists', () => {
  assert.equal(Config.dict.allowedAuthors.meta.volatile, true);
  assert.equal(options().autoReply, false);
  assert.equal(options().authors.size, 0);
  assert.deepEqual(cfg.prs, [41, 42]);
  assert.equal(options({ handle: { get: () => 'reviewer' } }).handle, 'reviewer');
  for (const invalid of [{ repository: 'bad/../repo' }, { allowedAuthors: '*' },
    { pullRequests: '-4' }, { intervalSeconds: 0 }, { handle: '.*' }]) {
    assert.ok(Config['~standard'].validate(invalid).issues);
  }
});

test('authentic author, complete token, no code, quoted comments, bots or replay', () => {
  assert.equal(requestText('请问 @Codex 为什么这样做？', 'codex'), '请问 为什么这样做？');
  for (const text of ['> @codex review', '~~~js\n@codex review\n~~~', '<!-- @codex -->',
    'foo@codex', '@codex-other', '    @codex', 'hi ' + String.fromCharCode(96) + '@codex' + String.fromCharCode(96)]) {
    assert.equal(requestText(text, 'codex'), null);
  }
  const comments = [item, ...[{ id: 80 }, { login: 'mallory' }, { type: 'Bot' }].map(user =>
    ({ ...item, user: { ...item.user, ...user } }))];
  assert.equal(requests({ ...snapshot, discussion: comments }, cfg).length, 1);
  assert.equal(requests(snapshot, cfg, Date.parse('2026-01-02')).length, 0);
  const [request] = requests(snapshot, cfg);
  const response = replyBody(request, 'OK @bob', pr.head.sha);
  assert.ok(!response.includes('@bob'));
  assert.equal(requests({ ...snapshot, discussion: [item, { ...item, body: response }] }, cfg).length, 0);
  assert.throws(() => replyBody(request, 'token=example', pr.head.sha));
});

test('review bodies and nested inline requests route to the original top-level thread', () => {
  const inline = [{ ...item, body: 'original' }, { ...item, id: 99, in_reply_to_id: 88 }];
  const reviews = [{ ...item, id: 100, submitted_at: item.created_at, state: 'COMMENTED' }];
  assert.deepEqual(requests({ ...snapshot, discussion: [], inline, reviews }, cfg).map(r => [r.kind, r.top]),
    [['inline', 88], ['reviews', null]]);
});

test('only public symbol matches and explicitly public notes enter reply context', async () => {
  const context = await contextFor(data, 41, '+ retryDelay');
  assert.deepEqual(context, { relevantSymbols: ['retryDelay'], publicNotes: ['Exponential backoff'] });
  assert.ok(!JSON.stringify(context).includes('SECRET'));
  assert.throws(() => answerFromEvents('{"type":"item.completed","item":{"type":"command_execution"}}\n{"type":"turn.completed"}'));
});

test('preview never posts, changed head, edited request or revoked access block posting', async () => {
  const operations = [];
  let fresh = snapshot;
  const args = { snapshot, settings: cfg, data, item: requests(snapshot, cfg)[0], current: () => true,
    reserve: () => operations.push('reserve'), generate: async () => 'Review result',
    api: { snapshot: async () => fresh, diff: async () => 'diff --git a/x b/x\n+ retryDelay',
      post: async () => { operations.push('post'); return { html_url: 'ok' }; } } };
  assert.match((await respond(args)).preview, /Review result/);
  for (const changed of [{ ...snapshot, pr: { ...pr, head: { sha: 'new' } } },
    { ...snapshot, discussion: [{ ...item, body: '@codex changed' }] }]) {
    fresh = changed;
    await assert.rejects(respond({ ...args, publish: true }), /Context changed/);
  }
  fresh = snapshot;
  await assert.rejects(respond({ ...args, current: () => false, publish: true }), /Context changed/);
  assert.deepEqual(operations, []);
  assert.equal((await respond({ ...args, publish: true })).url, 'ok');
  assert.deepEqual(operations, ['reserve', 'post']);
});
