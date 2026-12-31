'use strict';
const { releaseTagsOn } = require('./github');

const COMMIT = '3e573550b1d7f0c2a9e4d6b8c0a2e4f6a8b0c2d4';
const OTHER = '8c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d';
const TAG_OBJECT = 'a'.repeat(40);
const NESTED_TAG_OBJECT = 'b'.repeat(40);

const github = { apiUrl: 'https://api.github.test', repository: 'BoardGamesEmpire/backend', token: 'token' };
const ROOT = 'https://api.github.test/repos/BoardGamesEmpire/backend';

const ref = (name, sha, type = 'commit') => ({ ref: `refs/tags/${name}`, object: { sha, type } });

describe('releaseTagsOn (#601)', () => {
  let answers;

  beforeEach(() => {
    answers = {};
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const answer = answers[String(url).replace(ROOT, '')];

      return answer === undefined
        ? new Response('no such thing', { status: 404 })
        : new Response(JSON.stringify(answer), { status: 200 });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('names the release tags on the commit, and none on another commit', async () => {
    answers['/git/matching-refs/tags/v'] = [ref('v0.4.0', OTHER), ref('v0.4.1', COMMIT)];

    await expect(releaseTagsOn(github, COMMIT)).resolves.toEqual(['v0.4.1']);
  });

  it('follows an annotated tag to its commit, and a tag of a tag', async () => {
    answers['/git/matching-refs/tags/v'] = [ref('v0.1.0', TAG_OBJECT, 'tag')];
    answers[`/git/tags/${TAG_OBJECT}`] = { object: { sha: NESTED_TAG_OBJECT, type: 'tag' } };
    answers[`/git/tags/${NESTED_TAG_OBJECT}`] = { object: { sha: COMMIT, type: 'commit' } };

    await expect(releaseTagsOn(github, COMMIT)).resolves.toEqual(['v0.1.0']);
  });

  it("leaves out tags that aren't releases, without following them", async () => {
    answers['/git/matching-refs/tags/v'] = [ref('v0.4.1-rc.1', TAG_OBJECT, 'tag'), ref('vnext', COMMIT)];

    await expect(releaseTagsOn(github, COMMIT)).resolves.toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throws when GitHub doesn't answer, rather than read it as no release", async () => {
    await expect(releaseTagsOn(github, COMMIT)).rejects.toThrow('GitHub answered 404 for the release tags');
  });
});
