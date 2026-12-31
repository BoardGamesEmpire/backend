'use strict';
/**
 * The GitHub API calls publish and the release job make (#600, #601), with
 * the job's token. They use Node's own `fetch`, since the runner runs these
 * scripts with no install.
 */
const { RELEASE_TAG } = require('./rules');

const COMPARISONS = new Set(['identical', 'ahead', 'behind', 'diverged']);

/**
 * @typedef {object} GitHub
 * @property {string} apiUrl  `GITHUB_API_URL`
 * @property {string} repository  `<owner>/<name>`
 * @property {string} [token]  left out, the calls go unauthenticated, which a public repository allows
 */

async function get(github, path) {
  const url = `${github.apiUrl}/repos/${github.repository}${path}`;
  try {
    return await fetch(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'bge-image-tags',
        'x-github-api-version': '2022-11-28',
        ...(github.token && { authorization: `Bearer ${github.token}` }),
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    // fetch says only "fetch failed"; what failed is in its cause.
    throw new Error(`GitHub didn't answer ${url}: ${error.cause?.message ?? error.message}`, { cause: error });
  }
}

async function failure(response, what) {
  return new Error(`GitHub answered ${response.status} for ${what}: ${(await response.text()).slice(0, 500)}`);
}

/**
 * The commit a branch points at now.
 *
 * @param {GitHub} github
 * @param {string} branch
 * @returns {Promise<string>}
 */
async function branchTip(github, branch) {
  const response = await get(github, `/git/ref/heads/${branch}`);
  if (!response.ok) {
    throw await failure(response, `${branch}'s tip`);
  }

  return (await response.json()).object.sha;
}

/**
 * GitHub's compare status for `<base>...<head>`: 'ahead' when head descends
 * from base, 'behind' when base descends from head, 'identical' or 'diverged';
 * or 'missing' when GitHub doesn't have one of the two commits. One commit per
 * page, since only the status is read.
 *
 * @param {GitHub} github
 * @param {string} base
 * @param {string} head
 * @returns {Promise<string>}
 */
async function compare(github, base, head) {
  const response = await get(github, `/compare/${base}...${head}?per_page=1`);
  if (response.status === 404) {
    return 'missing';
  }

  if (!response.ok) {
    throw await failure(response, `${base}...${head}`);
  }

  const { status } = await response.json();
  if (!COMPARISONS.has(status)) {
    throw new Error(`GitHub compared ${base}...${head} as "${status}"`);
  }

  return status;
}

/**
 * The release tags on a commit: each `vX.Y.Z` that points at it, an annotated
 * tag through its tag object (#601). It asks GitHub rather than git, because the
 * job's checkout is shallow and holds no tags. GitHub answers with every tag
 * starting `v` at once: this route isn't paged.
 *
 * @param {GitHub} github
 * @param {string} commit
 * @returns {Promise<string[]>}
 */
async function releaseTagsOn(github, commit) {
  const response = await get(github, '/git/matching-refs/tags/v');
  if (!response.ok) {
    throw await failure(response, 'the release tags');
  }

  const refs = (await response.json()).map(({ ref, object }) => ({ name: ref.replace('refs/tags/', ''), object }));
  const found = [];
  for (const { name, object } of refs.filter((ref) => RELEASE_TAG.test(ref.name))) {
    if ((await taggedCommit(github, name, object)) === commit) {
      found.push(name);
    }
  }

  return found;
}

/** The commit a tag names. A lightweight tag points at it; an annotated one at a tag object, which may name another. */
async function taggedCommit(github, name, object) {
  let target = object;
  while (target.type === 'tag') {
    const response = await get(github, `/git/tags/${target.sha}`);
    if (!response.ok) {
      throw await failure(response, `the annotated tag ${name}`);
    }

    target = (await response.json()).object;
  }

  return target.sha;
}

/** How many Releases GitHub lists on a page, its most. */
const RELEASES_PER_PAGE = 100;

/**
 * Every GitHub Release of the repository, drafts included when the token can
 * see them (#601).
 *
 * @param {GitHub} github
 * @returns {Promise<{ tag_name: string, draft: boolean }[]>}
 */
async function listReleases(github) {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const response = await get(github, `/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`);
    if (!response.ok) {
      throw await failure(response, 'the Releases');
    }

    const listed = await response.json();
    releases.push(...listed);
    if (listed.length < RELEASES_PER_PAGE) {
      return releases;
    }
  }
}

module.exports = { branchTip, compare, listReleases, releaseTagsOn };
