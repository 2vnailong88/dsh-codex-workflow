import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardBranch } from './guard.mjs';
import { threadPlan, closeThreads } from './resolve.mjs';
import { run } from './runtime.mjs';
import { commands } from './command.mjs';
import { codex, subagent } from './subagent.mjs';
import { locked } from './dsh.mjs';

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'workflow-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
const target = { repository: 'org/demo', number: 12, branch: 'svg', author: 'me', base: 'master', head: 'a'.repeat(40) };
test('conflicts and dirty files block switches, aligned context switches master safely', async t => {
  const root = scratch(t);
  const git = (...args) => run('git', args, { cwd: root }).trim();
  git('init','-b','master');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-m','initial');
  git('branch','svg');
  git('branch','broadcast');
  const guard = text => guardBranch({ root }, target, [{ role: 'user', text }], []);
  await assert.rejects(guard('修复 broadcast'), /冲突/);
  await assert.rejects(guard('PR #13'), /冲突/);
  assert.equal(git('branch','--show-current'), 'master');
  await guard('修复 SVG #12');
  assert.equal(git('branch','--show-current'), 'svg');
  git('switch','broadcast');
  await assert.rejects(guard('广播功能'), /冲突/);
  writeFileSync(join(root, 'local'), 'keep');
  await assert.rejects(guard('修复 SVG'), /工作区/);
  assert.equal(git('branch','--show-current'), 'broadcast');
});

test('only verified, fully accepted, unchanged bot threads on the pushed head resolve once', async () => {
  const notes = ['A','B','C','D'].map(id => ({ id, thread: 'T'+id, solo: true, text: 'finding' }));
  const report = { passed: true, fixedIds: ['A','B','C'], decisions: notes.map((n,i) => ({
    id:n.id, choice:['accept','partial','reject','accept'][i] })) };
  const threads = threadPlan(notes, report);
  assert.deepEqual(threads.map(t => t.id), ['A']);
  const record = { threads, sha:'next', head:target.head };
  const pr = { number:12, headRefName:'svg', author:{login:'me'}, repository:{nameWithOwner:target.repository},
    state:'OPEN',headRefOid:'next' };
  const node = { id:'TA', pullRequest:pr, viewerCanResolve:true, comments:{totalCount:1,
    nodes:[{id:'A',body:'finding',pullRequestReview:{state:'COMMENTED',commit:{oid:target.head}}}]} };
  let mutations = 0;
  const close = () => closeThreads(target, record, undefined, async query => {
    if (query.startsWith('query')) return {viewer:pr.author,node};
    mutations++; node.isResolved=true;
    return {resolveReviewThread:{thread:node}};
  });
  node.comments.totalCount=2;
  assert.deepEqual(await close(), []);
  node.comments.totalCount=1;
  pr.headRefOid='external';
  await assert.rejects(close(), /变化/);
  pr.headRefOid='next';
  assert.deepEqual(await close(), ['A']);
  assert.deepEqual(await close(), []);
  assert.equal(mutations,1);
});

test('status and resume survive controller restart without a model turn', async t => {
  const old=process.env.DSH_RUNS_DIR;
  process.env.DSH_RUNS_DIR=scratch(t);
  t.after(()=>{ if (old===undefined) delete process.env.DSH_RUNS_DIR; else process.env.DSH_RUNS_DIR=old; });
  let hooks;
  const make = () => commands({ resolve:()=>({ repository:target.repository,prs:[] }),
    read:async()=>({...target,notes:[],receipt:{verdict:'clean'}}),
    jobs:()=>({start(spec){hooks=spec.run();return 'task';}}) });
  let cmd=make();
  const invoke=rawInput=>cmd.definition.handler({rawInput,signal:new AbortController().signal,
    agent:{session:{id:'s',readonlyView:()=>({seq:0,readEvents:()=>[]})}}});
  await invoke('start #12');
  assert.equal((await hooks.done).status,'completed');
  cmd.close();cmd=make();
  assert.match((await invoke('status')).text,/人工审查/);
  assert.match((await invoke('status 99')).text,/未找到进度/);
  assert.match((await invoke('resume')).text,/后台/);
  assert.equal((await hooks.done).status,'completed');
  cmd.close();
});

test('active lock cannot be reclaimed', async t => {
  const d=scratch(t);
  await locked(d,async()=>assert.rejects(locked(d,async()=>{}), /locked/));
});

test('interrupted verification restores only matching patch into a fresh clone and re-verifies', async t => {
  const dir = scratch(t), root = scratch(t);
  const git = (...args) => run('git', args, { cwd:root }).trim();
  git('init','-b','master');
  writeFileSync(join(root,'sample.txt'),'original\n');
  git('add','.');
  git('-c','user.name=test','-c','user.email=test@example.org','commit','-m','base');
  git('switch','-c','svg');
  const state = { head:git('rev-parse','HEAD'),pr:12, spec:{base:'master'}, checkpoint:'abc',
    review:{notes:[{id:'1',path:'sample.txt'}]} };
  const checkouts = new Set();
  let count=0;
  const agent = subagent(dir,(task,cwd,prompt,data)=>{
    if(task==='assess') return {goal:'change',projectRules:'none', decisions:[{id:'1',choice:'accept',reason:'yes'}]};
    if(task==='edit'){
      checkouts.add(cwd);
      const file=join(cwd,'sample.txt');
      if (data.recovery?.restored) assert.equal(readFileSync(file,'utf8').trim(),'patched');
      else writeFileSync(file,'patched\n');
      return {summary:'edit'};
    }
    count++;
    throw Error('quota interrupted');
  },root,'svg');
  await assert.rejects(agent.work(state,''),/quota interrupted/);
  await assert.rejects(agent.work({...state,resume:true},''),/quota interrupted/);
  assert.equal(count,2);
  assert.equal(checkouts.size,2);
  const saved=JSON.parse(readFileSync(join(dir,'resume-abc.json'),'utf8'));
  writeFileSync(join(dir,saved.file),'tampered');
  await assert.rejects(agent.work({...state,resume:true},''),/校验失败/);
});

for (const repeated of [true, false]) {
  test(repeated ? 'unchanged repair stops before another verification' : 'three local repairs then stop without a commit', async t => {
    const dir = scratch(t), root = scratch(t);
    const git = (...args) => run('git', args, { cwd: root }).trim();
    git('init', '-b', 'main');
    writeFileSync(join(root, 'sample.txt'), 'original\n');
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-m', 'base');
    git('switch', '-c', 'feature');
    const state = { head: git('rev-parse', 'HEAD'), pr: 12, spec: { base: 'main' }, checkpoint: 'abc',
      review: { notes: [{ id: '1', path: 'sample.txt' }] } };
    let attempts = 0;
    const agent = subagent(dir, (task, cwd, prompt, data) => {
      if (task === 'assess') return { goal: 'change', projectRules: 'none',
        decisions: [{ id: '1', choice: 'accept', reason: 'yes' }] };
      if (task === 'edit') {
        if (attempts) assert.match(data.failure, /outside viewport/);
        writeFileSync(join(cwd, 'sample.txt'), 'patch ' + (repeated ? 0 : attempts) + '\n');
        return { summary: 'candidate' };
      }
      attempts++;
      return codex(task, cwd, prompt, data, (_, args) => {
        writeFileSync(args[args.indexOf('--output-last-message') + 1], JSON.stringify({
          passed: false, selfReview: 'token=private', tests: 'extra probe outside viewport' }));
        return JSON.stringify({ type: 'item.completed', item: { type: 'command_execution',
          command: 'sh gradlew build --no-daemon --offline', status: 'completed',
          exit_code: 0, aggregated_output: 'BUILD SUCCESSFUL' } });
      });
    }, root, 'feature');
    await assert.rejects(agent.work(state, ''), repeated ? /未产生新补丁/ : /已补修 3 次/);
    assert.equal(attempts, repeated ? 1 : 4);
    const saved = JSON.parse(readFileSync(join(dir, 'resume-abc.json'), 'utf8'));
    assert.match(saved.reason, /outside viewport/);
    assert.doesNotMatch(saved.reason, /private/);
    assert.equal(git('rev-parse', 'HEAD'), state.head);
  });
}
