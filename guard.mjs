import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { check } from './runtime.mjs';

const exec = promisify(execFile);
export async function guardBranch(cfg, target, messages, bound, signal, switchBranch = true) {
  const { number, branch, head } = target;
  const git = async (...args) => (await exec('git', args, {
    cwd: cfg.root, signal, windowsHide: true, timeout: 30000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })).stdout.trim();
  const current = await git('branch', '--show-current');
  const label = '#' + number + ' → ' + branch;
  check(!bound.length || (bound.length === 1 && bound[0] === number), '会话绑定与 ' + label + ' 冲突。');
  const recent = ['user', 'assistant'].flatMap(role => messages.filter(m => m.role === role).slice(-5).reverse());
  const refs = (await git('for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n');
  const remote = (await git('for-each-ref', '--format=%(refname:strip=3)', 'refs/remotes/origin')).split('\n');
  const names = new Set([branch, ...refs.concat(remote).map(s => s.trim()).filter(s => s && !['main','master','HEAD',target.base].includes(s))]);
  for (const { text } of recent) {
    const ids = [...text.matchAll(/(?:#|\bPR\s*#?|\/pull\/)([1-9]\d*)\b/gi)].map(m => Number(m[1]));
    const words = text.match(/[A-Za-z0-9_/-]+/g) ?? [];
    const named = [...names].filter(n => words.some(w => w.toLowerCase() === n.toLowerCase()));
    const explicit = [...text.matchAll(/(?:分支\s*[为是:：]\s*|\bbranch\s*[:=]\s*)([a-z0-9_./-]+)/gi)]
      .map(m => m[1]).filter(n => !['main','master',target.base].includes(n));
    if (text.includes('广播') && names.has('broadcast')) named.push('broadcast');
    if (!ids.length && !named.length && !explicit.length) continue;
    check(ids.every(id => id === number) && named.concat(explicit).every(n => n === branch),
      '会话目标 ' + [...ids.map(n => '#' + n), ...named, ...explicit].join('、') + ' 与 ' + label + ' 冲突，未修改。');
    break;
  }
  if (!switchBranch || current === branch) return;
  check(current && !await git('status', '--porcelain', '--untracked-files=all'),
    '工作区有改动或 HEAD 已分离，未切换至 ' + label);
  await git('check-ref-format', '--branch', branch);
  if (!refs.map(n => n.trim()).includes(branch)) {
    await git('fetch', '--no-tags', 'origin', 'refs/heads/' + branch);
    check(await git('rev-parse', 'FETCH_HEAD') === head, '远端分支已变化。');
    await git('switch', '--no-overwrite-ignore', '-c', branch, head);
  } else {
    await git('switch', '--no-overwrite-ignore', '--', branch);
  }
  check(await git('branch', '--show-current') === branch, '工作区分支切换失败。');
}
