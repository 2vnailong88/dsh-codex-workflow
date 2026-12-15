import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { coordinate, decide, terminal } from './coordinator.mjs';
import { github, validKey } from './github.mjs';
import { check, config, gradleHome, nonempty } from './runtime.mjs';
import { subagent } from './subagent.mjs';

const help = [
  'node dsh.mjs run <key> "<goal>"',
  'node dsh.mjs status <key>',
  'node dsh.mjs answer <key> "<clarification>"',
  'node dsh.mjs resume <key>',
  'node dsh.mjs stop <key>',
  'Keys use 1–48 lowercase letters, digits and hyphens. Reuse a key to resume.',
].join('\n');

export function saveState(dir, state) {
  const tmp = join(dir, 'state.tmp');
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600, flush: true });
  renameSync(tmp, join(dir, 'state.json'));
}

export async function locked(dir, action) {
  const file = join(dir, 'runner.lock');
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number(readFileSync(file, 'utf8'));
    check(Number.isSafeInteger(pid) && pid > 0, 'Invalid lock: ' + file);
    try { process.kill(pid, 0); }
    catch (err) {
      if (err.code !== 'ESRCH') throw err;
      const claim = file + '.recover';
      writeFileSync(claim, String(process.pid), { flag: 'wx' });
      try {
        check(readFileSync(file, 'utf8') === String(pid), 'Lock owner changed');
        unlinkSync(file);
        writeFileSync(file, String(process.pid), { flag: 'wx' });
      } finally { unlinkSync(claim); }
      return withLock(file, action);
    }
    throw new Error('Run already locked. Check the owning PID in ' + file);
  }
  return withLock(file, action);
}

async function withLock(file, action) {
  const release = () => unlinkSync(file);
  process.once('exit', release);
  try {
    return await action();
  } finally {
    process.off('exit', release);
    release();
  }
}

function describe(state) {
  const { key, phase, head, issue, pr, revisions, reason } = state;
  const url = 'https://github.com/' + config.repository;
  return {
    key, phase, revisions, head, reason,
    issue: issue && url + '/issues/' + issue, pr: pr && url + '/pull/' + pr,
    questions: phase === 'clarify' ? state.spec.questions : undefined,
  };
}

export async function main(args, api = github(), log = console.log) {
  const [command, key, ...rest] = args;
  if (!command || command === '--help') return log(help);
  check(['run', 'resume', 'answer', 'status', 'stop'].includes(command)
    && nonempty(key) && validKey(key), help);
  const input = rest.join(' ').trim();
  check(['run', 'answer'].includes(command) ? nonempty(input) : !input, help);

  const root = process.env.DSH_RUNS_DIR || join(homedir(), '.dsh-codex-workflow');
  const dir = resolve(root, config.repository, key);
  const file = join(dir, 'state.json');
  const stop = join(dir, 'STOP');
  const load = () => JSON.parse(readFileSync(file, 'utf8'));
  if (command !== 'run') check(existsSync(file), 'Unknown run key');
  if (command === 'status') return log(describe(load()));
  if (command === 'stop') {
    writeFileSync(stop, 'Stop at next checkpoint\n');
    return log('Stop requested. An idle run will consume this on resume.');
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  await locked(dir, async () => {
    const save = state => {
      saveState(dir, state);
      log(describe(state));
    };
    let state;
    if (existsSync(file)) {
      state = load();
      check(state.key === key && state.repository === config.repository && state.base === config.base,
        'Run configuration mismatch');
      if (command === 'run') check(state.request === input, 'Key already used for a different request');
      if (command === 'answer') {
        check(state.phase === 'clarify', 'No open clarification');
        state.goal += '\nClarification from operator: ' + input;
        state.phase = 'start';
        save(state);
      }
      if (terminal(state)) return log(describe(state));
      check(state.author === await api.author(), 'GitHub account changed since this run started');
    } else {
      check(existsSync(join(gradleHome, 'wrapper', 'dists')),
        'Warm the dedicated Gradle cache first. See README.md.');
      if (process.env.JAVA_HOME) {
        check(existsSync(join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')),
          'JAVA_HOME does not point to an installed JDK. Select Java 25 for this session.');
      }
      state = { key, repository: config.repository, base: config.base, author: await api.author(),
        goal: input, request: input, phase: 'start', revisions: 0, history: [] };
      save(state);
    }
    const control = join(dir, 'control');
    mkdirSync(control, { recursive: true });
    await coordinate(state, {
      api, worker: subagent(dir), save, ask: packet => decide(control, packet),
      stopping: () => existsSync(stop),
    });
  });
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
