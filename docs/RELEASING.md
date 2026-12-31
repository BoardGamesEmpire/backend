# Releasing

The root `package.json` holds the last release's version, and `package-lock.json` repeats it. A build stamps the server version into every process role, plugin compatibility checks and the images' labels (`libs/common/version`).

What a build reports, after `0.5.0`:

| Build                                                          | Server version                                                |
| -------------------------------------------------------------- | ------------------------------------------------------------- |
| The release's own commit                                       | `0.5.0`                                                       |
| A later commit on `master`, as `edge` holds                    | `0.5.1-edge.25`, where 25 counts the merges since the release |
| Any other: a local image, a checkout, or CI's checks and tests | `0.5.1-dev`                                                   |

**Nobody edits the version.** `.github/workflows/release.yml` does, once a night or when someone runs it (#601):

```sh
gh workflow run release.yml
```

## What makes a release

The types of the commits on `master` since the last release decide it:

| Commit                                                    | Release, while the version is `0.x` |
| --------------------------------------------------------- | ----------------------------------- |
| `feat`                                                    | minor                               |
| Any type marked breaking (`feat!:`, or `BREAKING CHANGE`) | minor                               |
| `fix`, `perf`                                             | patch                               |
| `revert`, when its body says `This reverts commit <sha>`  | patch                               |
| Anything else (`docs`, `chore`, `build`, `ci`, `test`, …) | none                                |

GitHub's own Revert button makes a commit with no type, which releases nothing. To release a revert, give its commit a `fix:` subject.

A change that releases nothing still reaches `edge` when it merges, and goes out in the next release that something else causes.

## How one is made

1. `release.yml` waits for the whole CI run on master's newest commit to succeed, publishing included. CodeQL and `redis-compat` don't hold it back.
2. [semantic-release](https://semantic-release.gitbook.io) works out the version (`.releaserc.json`), commits `chore(release): X.Y.Z` with the two version files straight to `master`, and tags that commit `vX.Y.Z`.
3. That commit's own CI run builds and tests it like any other. Its `publish images` job then points `X.Y.Z` at the index it just tested, in all three packages. Nothing is built twice.
4. The `GitHub release` job creates a pre-release, with notes from the pull requests merged since the last version that has one.

`edge` doesn't wait for a release: it moves with every merge. No two commits on `master` report the same version (#2076).

An edge version ranks above the last release and below the next one, whether that turns out to be `0.5.1` or `0.6.0`. So a plugin made for `^0.5.0` runs on it. A plugin that asks for exactly `0.5.0` doesn't, and one that asks for `^0.6.0` waits for the release.

To find the commit an edge version names, count along `master` from the release before it. For `0.5.1-edge.25`:

```sh
git fetch --tags origin
git rev-list --first-parent --reverse v0.5.0..origin/master | sed -n '25p'
```

That commit's first seven characters give its images' tag, `sha-<short>`. The image's `org.opencontainers.image.revision` label names the commit too.

An `X.Y.Z` tag never moves. A tag that isn't exactly `vX.Y.Z` is never published as a release, so a plugin's release tags and release candidates are ignored.

There is no `stable` or `latest` yet, and no release candidates (#2067).

## Setting it up, once

1. Install the `bge-release` GitHub App, which the web client's releases use too, on this repository. It needs write access to contents.
2. Create an environment named `release`, limited to the `master` branch. Give it two values from the App's settings page (the organization's Settings, Developer settings, GitHub Apps, `bge-release`):
   - The variable `RELEASE_APP_CLIENT_ID` is the Client ID shown there. It isn't secret, and it's the same one the web client's `release` environment has.
   - The secret `RELEASE_APP_PRIVATE_KEY` is the whole `.pem` file that "Generate a private key" downloads. GitHub shows a key only once, so generate one for this repository. The web client's key goes on working.
3. Add the App to the bypass list of the "Passing Tests" ruleset. The release commit goes straight to `master`, which the ruleset otherwise refuses.

## The first release

Until master's history has a `vX.Y.Z` tag, `release.yml` does nothing, because semantic-release would otherwise start at `1.0.0`. So `0.1.0` is tagged by hand, on the merge commit that set the version:

```sh
git tag v0.1.0 <merge commit>
git push origin v0.1.0
```

Once that commit's CI run has finished, re-run its `publish images` job. `GitHub release` runs after it.

## When something fails

Each step can be repeated: what an earlier attempt wrote is left as it is.

- **`tested commit` failed:** CI failed on master's newest commit. Fix master, or re-run that CI run if it was a flake, then run `release.yml` again.
- **`tested commit` says the newest commit has no CI run:** its message probably holds a skip marker, such as `[skip ci]`, and GitHub starts no run for such a push. Merge something without one. That commit's CI run tests both, and the next release carries both.
- **`Read the labels` or `Build the images` says it can't work the version out:** the build looks through `master`'s history for the commit that set the version in `package.json`, and needs all of it. The job's checkout has lost `fetch-depth: 0`, or git couldn't fetch a file. Re-run it if it was the second.
- **`Read the labels` or `Build the images` says a commit set the version below the last release's:** someone reverted a release commit, or restored an earlier version than the last. No image is built until the version in `package.json` and `package-lock.json` is back at the last release's, because the builds would repeat version numbers already used. Restore it, and revert the change that was wrong instead of the release. The count then goes on from the release.
- **`release` failed on the App's credentials:** the `release` environment lacks the variable or the secret.
- **`release` failed to push, with `GH013` or "rule violations":** the App isn't on the ruleset's bypass list.
- **`release` failed to push, with "fetch first" or as a non-fast-forward:** a merge landed meanwhile. Run it again, or leave it to the next night.
- **The release commit is on `master` without its tag:** push `vX.Y.Z` on that commit by hand, then re-run its `publish images` job once its CI run has finished.
- **The release commit's CI failed:** re-run its failed jobs. If the commit can't pass, fix master. The next release carries everything, and the failed version is never published. Its changes are listed in the next release's notes.
- **`publish images` says a version tag names another digest:** someone wrote that tag by hand. The job wrote no version tag. Find out what the tag names before removing it.
- **`GitHub release` failed:** re-run it alone. If it says no earlier version has a Release, create `v0.1.0`'s first, by re-running that commit's job.

GitHub disables a scheduled workflow in a public repository after 60 days without activity. Someone then has to enable it again under Actions.

## The tools

`tool/release` holds semantic-release's own `package.json` and lockfile, apart from the workspace. The job that installs them can push to `master`, so every version is pinned, no install script runs, and nothing younger than five days is taken.

To change a version there, use npm 11:

```sh
cd tool/release
npx npm@11 install --package-lock-only
```

npm 12 refuses to write this lockfile. semantic-release depends on `npm`, whose bundled packages npm 12 fetches by address, which it no longer allows by default. npm/cli#9819 would fix it.

## At `1.0.0`

Remove the `breaking` rule from `.releaserc.json`, so that a breaking change means a major version. Until then, no commit makes a `1.0.0`.
