import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)));
if (process.env.DSH_WORKFLOW_REPO) config.repository = process.env.DSH_WORKFLOW_REPO;
if (process.env.DSH_WORKFLOW_BASE) config.base = process.env.DSH_WORKFLOW_BASE;
export const gradleHome = join(homedir(), '.dsh-codex-workflow', 'gradle-home');

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

for (const [key, value] of Object.entries(config)) {
  if (['repository', 'base', 'pilot'].includes(key)) continue;
  check(Number.isSafeInteger(value) && value >= (key === 'maxRevisions' ? 0 : 1), 'Invalid ' + key);
}

export function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function run(command, args, { cwd, input, env, timeout = 90_000 } = {}) {
  if (command === 'git' || command === 'gh') {
    env = { ...(env ?? process.env) };
    delete env.DSHCW_MCP_TOKEN;
    delete env.DSHCW_MCP_PORT;
  }
  const result = spawnSync(command, args, {
    cwd, input, env, timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    // Do not echo stdin, the command arguments, or the agent's transcript.
    const diagnostic = ['git', 'gh'].includes(command) ? result.stderr.trim().slice(-600) : '';
    throw new Error(`${command} failed (${result.status ?? result.signal}) ${diagnostic}`);
  }
  return result.stdout;
}

// Keep provider credentials separate. Run the worker in a dedicated OS account
// for isolation from credential stores and other files in the user's home.
export function agentEnv(provider) {
  const system = /^(PATH|PATHEXT|HOME|USER|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*|SYSTEMROOT|WINDIR|COMSPEC|PSMODULEPATH|TEMP|TMP|TMPDIR|LANG|LC_.*|JAVA_HOME)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => system.test(name)));
  const allowed = provider === 'dsh' ? ['DSH_HOME', 'DEEPSEEK_API_KEY'] : ['CODEX_HOME', 'CODEX_API_KEY'];
  for (const name of allowed) if (process.env[name]) env[name] = process.env[name];
  if (provider === 'codex') env.GRADLE_USER_HOME = gradleHome;
  return env;
}

// Only idempotent reads use automatic transport retries.
export async function retryRead(read, retries = config.readRetries, delay = sleep) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= retries || /HTTP 4(?!29)\d\d/.test(error.message)) throw error;
      await delay(Math.min(30_000, 1000 * 2 ** attempt));
    }
  }
}
