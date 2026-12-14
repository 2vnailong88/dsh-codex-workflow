import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, win32 } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const config = JSON.parse(readFileSync(new URL('./config.json', import.meta.url)));
if (process.env.DSH_WORKFLOW_REPO) config.repository = process.env.DSH_WORKFLOW_REPO;
if (process.env.DSH_WORKFLOW_BASE) config.base = process.env.DSH_WORKFLOW_BASE;
const local = join(homedir(), '.dsh-codex-workflow');
const buildFile = join(local, 'build.json');
const build = existsSync(buildFile) ? JSON.parse(readFileSync(buildFile, 'utf8').replace(/^\uFEFF/, '')) : {};
export const buildRoot = build.root;
export const verificationOutputs = Object.entries(build.verificationOutputs ?? {})
  .find(([repo]) => repo.toLowerCase() === config.repository.toLowerCase())?.[1] ?? [];
if (buildRoot !== undefined) check(isAbsolute(buildRoot) && statSync(buildRoot).isDirectory(), 'Invalid build.json root');
export const gradleHome = join(buildRoot ?? local, 'gradle-home');

export function check(ok, message) {
  if (!ok) throw new Error(message);
}

for (const [key, value] of Object.entries(config)) {
  if (['repository', 'base', 'pilot'].includes(key)) continue;
  check(Number.isSafeInteger(value) && value >= (key === 'maxRevisions' ? 0 : 1), 'Invalid ' + key);
}

export const secret = /(?:gh[pousr]_|github_pat_|sk-[\w-]{12}|Bearer\s+|-----BEGIN|(?:password|secret|api[_-]?key|token)\s*[:=])/i;

export function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

// Windows GUI hosts do not inherit the extra PATH entries of a Codex terminal.
// Resolve a native executable before spawning so a checkout-local codex.exe
// cannot win the Windows current-directory search.
function installedPackage() {
  const root = process.env.SystemRoot;
  if (!root) return '';
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
    'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation'],
  { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout.trim() : '';
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

export function windowsCodex(path, locate = installedPackage, exists = isFile) {
  for (const entry of (path ?? '').split(';')) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!win32.isAbsolute(dir)) continue;
    const exe = win32.join(dir, 'codex.exe');
    if (exists(exe)) return exe;
  }
  const root = locate();
  if (root && win32.isAbsolute(root)) {
    const exe = win32.join(root, 'app', 'resources', 'codex.exe');
    if (exists(exe)) return exe;
  }
  throw new Error('找不到 Codex CLI。请确认 Windows 已安装 Codex，或将 codex.exe 所在目录加入 PATH 后重启 dsh。');
}

let resolved;
export function codexExecutable() {
  if (process.platform !== 'win32') return 'codex';
  if (!resolved || !isFile(resolved)) resolved = windowsCodex(process.env.PATH);
  return resolved;
}

export function run(command, args, { cwd, input, env, timeout = 90_000 } = {}) {
  if (command === 'git' || command === 'gh') {
    env = { ...(env ?? process.env) };
    delete env.DSHCW_MCP_TOKEN;
    delete env.DSHCW_MCP_PORT;
  }
  const executable = command === 'codex' ? codexExecutable() : command;
  const result = spawnSync(executable, args, {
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

export function configureJava(env, javaHome, platform = process.platform, exists = isFile) {
  if (!javaHome) return;
  const path = platform === 'win32' ? win32 : { join, isAbsolute };
  const bin = path.join(javaHome, 'bin');
  const ext = platform === 'win32' ? '.exe' : '';
  check(path.isAbsolute(javaHome) && ['java', 'javac'].every(exe => exists(path.join(bin, exe + ext))),
    'Invalid JDK in .dsh-codex-workflow/build.json (javaHome).');
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'JAVA_HOME') delete env[name];
  env.JAVA_HOME = javaHome;
  env[key] = bin + (platform === 'win32' ? ';' : ':') + (env[key] ?? '');
}

// Keep provider credentials separate. Run the worker in a dedicated OS account
// for isolation from credential stores and other files in the user's home.
export function agentEnv(provider) {
  const system = /^(PATH|PATHEXT|HOME|USER|USERNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES.*|SYSTEMROOT|WINDIR|COMSPEC|PSMODULEPATH|TEMP|TMP|TMPDIR|LANG|LC_.*|JAVA_HOME)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => system.test(name)));
  const allowed = provider === 'dsh' ? ['DSH_HOME', 'DEEPSEEK_API_KEY'] : ['CODEX_HOME', 'CODEX_API_KEY'];
  for (const name of allowed) if (process.env[name]) env[name] = process.env[name];
  if (provider === 'codex') {
    env.GRADLE_USER_HOME = gradleHome;
    const extra = join(gradleHome, 'offline-dependencies');
    if (existsSync(join(extra, 'modules-2'))) env.GRADLE_RO_DEP_CACHE = extra;
    configureJava(env, build.javaHome);
  }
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
