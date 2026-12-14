import { check, config, retryRead, run } from './runtime.mjs';

export const marker = key => '<!-- dsh-codex:v1:' + key + ' -->';
export const reviewMarker = sha => '<!-- dsh-codex-review:v1:' + sha + ' -->';
export const branchFor = key => 'codex/dsh-' + key;
export const validKey = key => /^[a-z0-9][a-z0-9-]{0,47}$/.test(key);
const prefix = 'repos/' + config.repository + '/';

export function github(exec = run) {
  const api = (path, args = [], input) =>
    exec('gh', ['api', '--hostname', 'github.com', path, ...args], { input });
  const get = path => retryRead(() => JSON.parse(api(prefix + path)));
  const list = path => retryRead(() =>
    JSON.parse(api(prefix + path, ['--paginate', '--slurp'])).flat());
  const post = (path, data) => JSON.parse(api(prefix + path,
    ['--method', 'POST', '--input', '-'], JSON.stringify(data)));

  return {
    author: () => retryRead(() => JSON.parse(api('user')).login),
    getPull: number => get('pulls/' + number),
    getIssue: number => get('issues/' + number),
    diff: number => retryRead(() => api(prefix + 'pulls/' + number,
      ['--header', 'Accept: application/vnd.github.diff'])),
    reviews: number => list('pulls/' + number + '/reviews?per_page=100'),
    inline: number => list('pulls/' + number + '/comments?per_page=100'),
    discussion: number => list('issues/' + number + '/comments?per_page=100'),
    postReview: (number, review) => post('pulls/' + number + '/reviews', review),

    async find(kind, state) {
      const owner = config.repository.split('/')[0];
      const filter = kind === 'issues' ? 'creator=' + encodeURIComponent(state.author)
        : 'head=' + encodeURIComponent(owner + ':' + branchFor(state.key));
      const items = await list(kind + '?state=all&per_page=100&' + filter);
      const matches = items.filter(item => kind === 'pulls' ||
        (!item.pull_request && item.body?.startsWith(marker(state.key))));
      check(matches.length <= 1, 'Multiple matches for this key. Inspect GitHub.');
      return matches[0];
    },

    create(kind, state) {
      const { title, prompt, acceptance } = state.spec;
      const body = [marker(state.key), prompt, '## Acceptance criteria',
        acceptance.map(item => '- ' + item).join('\n')].join('\n\n');
      if (kind === 'issues') return post(kind, { title, body });
      return post(kind, {
        head: branchFor(state.key), base: config.base, draft: true, title,
        body: body + '\n\nCloses #' + state.issue + '\n\n## Verification\n\n' + state.report.tests,
      });
    },
  };
}

export function checkManaged(item, state) {
  check(item.user.login === state.author && item.body?.startsWith(marker(state.key)),
    'Unexpected GitHub author or missing run marker');
  check(item.state === 'open', 'Managed issue or PR is closed');
}

export function checkPull(pr, state) {
  checkManaged(pr, state);
  check(pr.head.repo?.full_name === config.repository && pr.head.ref === branchFor(state.key)
    && pr.base.ref === config.base && pr.head.sha === state.head,
  'PR repository, branch, base or head changed. Refusing to continue.');
}

// One trusted, submitted, commit-bound review is the entire feedback envelope.
// Issue comments, reactions and review text alone cannot authorize a revision.
export function feedback(reviews, sha) {
  const review = reviews.filter(r => r.user?.login === 'github-actions[bot]'
    && r.commit_id === sha && r.submitted_at && r.body?.startsWith(reviewMarker(sha))).at(-1);
  if (!review || !['APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) return null;
  return { id: review.id, sha, verdict: review.state, comments: review.body.slice(reviewMarker(sha).length).trim() };
}
