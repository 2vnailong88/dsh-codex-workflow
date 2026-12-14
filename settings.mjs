import { check, config } from './runtime.mjs';

const fields = {
  repository: ['string', config.repository, 'GitHub 仓库 / Repository (owner/repo)'],
  base: ['string', config.base, '新任务的目标分支 / Base branch'],
  projectFile: ['string', '', '每轮完整读取的项目文档（可选，仓库内路径或仓库到路径的 JSON 映射） / Project file'],
  maxRounds: ['number', 6, '已有 PR 自动修订上限（1–20） / Maximum revision rounds'],
  pullRequests: ['string', (config.pilot ?? []).join(', '), '监听 PR 编号 / PR numbers (comma separated, optional #)'],
  allowedAuthors: ['string', '', '提及白名单 / Allowed authors (login or login:id, comma separated)'],
  handle: ['string', 'codex', '触发名 / Mention handle without @'],
  listen: ['boolean', false, '自动检测已绑定 PR 的新提及 / Watch bound PRs for new mentions'],
  autoReply: ['boolean', false, '用当前 gh 账号公开回复 / Post public replies as the gh user (off = preview)'],
  intervalSeconds: ['number', 120, '轮询间隔（秒） / Poll interval in seconds (60–3600)'],
};

const split = value => [...new Set(value.split(/[,，\s]+/).filter(Boolean))];
const login = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

function read(input = {}) {
  const values = {};
  for (const [key, [type, fallback]] of Object.entries(fields)) {
    const raw = input?.[key];
    const value = (typeof raw?.get === 'function' ? raw.get() : raw) ?? fallback;
    check(typeof value === type, 'Invalid ' + key);
    values[key] = type === 'string' ? value.trim() : value;
  }
  return values;
}

export function options(input) {
  const settings = read(input);
  const { repository, base, handle, intervalSeconds } = settings;
  check(!repository || (/^[\w-]+\/[\w.-]+$/.test(repository) && !repository.includes('..')), 'Expected owner/repo');
  check(/^[a-z0-9][\w./-]*$/i.test(base) && !base.includes('..'), 'Invalid base branch');
  check(login.test(handle), 'Invalid mention handle');
  check(Number.isInteger(intervalSeconds) && intervalSeconds >= 60 && intervalSeconds <= 3600, 'Invalid poll interval');
  check(Number.isInteger(settings.maxRounds) && settings.maxRounds >= 1 && settings.maxRounds <= 20, 'Invalid revision limit');
  const prs = split(settings.pullRequests).map(value => {
    check(/^#?[1-9]\d{0,9}$/.test(value), 'Invalid PR number');
    return Number(value.replace('#', ''));
  });
  check(prs.length <= 30, 'Select at most 30 PRs');
  const authors = new Map();
  for (const entry of split(settings.allowedAuthors.toLowerCase())) {
    const [name, id, extra] = entry.split(':');
    check(login.test(name) && !authors.has(name) && extra === undefined
      && (id === undefined || /^[1-9]\d*$/.test(id)), 'Expected unique login or login:id');
    authors.set(name, id);
  }
  return { ...settings, prs: [...new Set(prs)], authors };
}

// Cordis settings exposes volatile descriptors as editable plugin fields.
// Keep the form values serializable. Derive Maps only when reading a snapshot.
export const Config = {
  type: 'object', meta: {},
  dict: Object.fromEntries(Object.entries(fields).map(([key, [type, value, description]]) =>
    [key, { type, meta: { default: value, description, volatile: true },
      toJSON() { return { type, meta: { ...this.meta } }; } }])),
  toJSON() { return JSON.parse(JSON.stringify({ type: this.type, meta: this.meta, dict: this.dict })); },
  '~standard': {
    version: 1, vendor: 'dsh-codex-workflow',
    validate(input) {
      try { options(input); return { value: read(input) }; }
      catch (error) { return { issues: [{ message: error.message }] }; }
    },
  },
};
