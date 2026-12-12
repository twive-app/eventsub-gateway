# Releasing

For maintainers: how a version of the gateway gets from `dev` to a GitHub release and a Docker image. Everything below
is done by the workflows in [`workflows/`](workflows) – [section 5](#5-workflows) lists them all.

- [1. Versioning](#1-versioning)
- [2. Branches](#2-branches)
- [3. Creating a release](#3-creating-a-release)
- [4. Prereleases](#4-prereleases)
- [5. Workflows](#5-workflows)
- [6. When something goes wrong](#6-when-something-goes-wrong)
- [7. Hotfix](#7-hotfix)
- [8. Once, before the first release](#8-once-before-the-first-release)
- [9. Checklist](#9-checklist)

## 1. Versioning

[SemVer](https://semver.org). There are exactly two kinds of versions:

- **Releases:** `X.Y.Z`, tag `vX.Y.Z`
- **Prereleases:** `X.Y.Z-alpha.N`, `X.Y.Z-beta.N`, `X.Y.Z-rc.N`, tag `vX.Y.Z-beta.N` etc.

| Bump      | When                                                                                                                                                                                                                                                                                                                               |
|-----------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| **Major** | Breaking for apps or operators: a protocol change clients have to follow (new API version `v`, removed/renamed fields, opcodes or events, changed close code semantics), a removed or renamed environment variable, a changed default that changes behaviour, data in Redis that a downgrade can't read, a raised cluster protocol |
| **Minor** | Backwards compatible additions: new events, opcodes, fields or close codes, new optional environment variables, new endpoints                                                                                                                                                                                                      |
| **Patch** | Fixes and internal changes without new behaviour for apps or operators (also dependency and base image updates)                                                                                                                                                                                                                    |

The version comes **only from the tag** – nobody bumps it by hand. `package.json` always keeps the placeholder
`"version": "0.0.0"` (CI fails otherwise); the release and publish workflows write the version of the tag into
`package.json` while building, and the release workflow keeps that state on a branch `release/vX.Y.Z`. Tags in any
other format are rejected. Images built from `dev` report the latest tag before them plus the commit, e.g.
`1.2.3-dev.abc1234` (`0.0.0-dev.…` before the first release); local builds report `0.0.0`.

## 2. Branches

Development happens on `dev`, releases are cut from `main`:

1. Open a pull request `dev` → `main`.
2. Wait for the [checks](#checks) of *Continuous Integration* (`ci.yml`): *Typecheck & ESLint*, *Dependency review*,
   *Commit messages* and *Build*.
3. Merge with a normal merge commit.

`main` gets no Docker image of its own – its releases become `vX.Y.Z` and `latest`. Every push to `dev` builds the
image `dev` (see [section 5](#5-workflows)).

## 3. Creating a release

1. **Tag `main`** after the pull request `dev` → `main` is merged – the tag is the version (`v1.2.3`, or e.g.
   `v1.3.0-beta.1` for a prerelease):

   ```bash
   git switch main && git pull
   git tag -a v1.2.3 -m "v1.2.3"
   git push origin v1.2.3
   ```

2. **The *Release* workflow runs** (`release.yaml`, on every pushed tag `v*`):
   1. Runs `ci.yml` on the tagged commit (typecheck, ESLint, dependency audit, tests, binaries with smoke test) – a red
      commit gets no release.
   2. Checks the tag format and writes its version into `package.json` – an invalid tag stops the run before anything
      is built.
   3. Creates the branch `release/v1.2.3` from the tagged commit and pushes it with the commit
      `ci(Release): bump version to 1.2.3` (the stamped `package.json`). The tag itself keeps pointing to the commit on
      `main` with `0.0.0`.
   4. Compiles `eventsub-gateway-linux-x64` (`bun-linux-x64-baseline`) and `eventsub-gateway-linux-arm64`
      and checks that `./eventsub-gateway-linux-x64 --version` prints `1.2.3`.
   5. Writes `checksum.txt` (SHA-256 of both binaries) and a signed build provenance attestation of both binaries.
   6. Creates a **draft** release for the tag with the three files and generated notes (merged pull requests since
      the last release) – marked as prerelease for `-alpha.N`, `-beta.N` and `-rc.N`.

3. **Review the draft** under *Releases*: the files are attached, the prerelease flag is right. Write the release notes
   – the draft starts with the generated list of merged pull requests; group them into *Features* (`feat`) and
   *Fixes* (`fix`) and call out anything breaking or any new environment variable, with what operators have to do
   (an *Upgrade notes* section).

4. **Publish** the draft. The *Docker Publish* workflow (`docker-publish.yml`, `release: published`) runs the checks
   again, checks out the tag and builds the image with its version for `linux/amd64` and `linux/arm64` – with SBOM,
   build provenance and a vulnerability scan (results in the *Security* tab) – with the tags
   - `v1.2.3`, and
   - `latest` – only if the release is not marked as prerelease.

5. **Verify:**

   ```bash
   docker run --rm ghcr.io/twive-app/eventsub-gateway:v1.2.3 --version    # 1.2.3
   docker run --rm ghcr.io/twive-app/eventsub-gateway:latest --version    # 1.2.3 (not for prereleases)
   ```

   and download a binary from the release: `sha256sum --check --ignore-missing checksum.txt`,
   `./eventsub-gateway-linux-x64 --version`. Both were built by our workflows if
   `gh attestation verify oci://ghcr.io/twive-app/eventsub-gateway:v1.2.3 --owner twive-app` and
   `gh attestation verify eventsub-gateway-linux-x64 --owner twive-app` succeed.

## 4. Prereleases

A prerelease is a version with `-alpha.N`, `-beta.N` or `-rc.N` (`release.yaml` sets the prerelease flag of the draft
from it) – just tag e.g. `v1.3.0-beta.1`. `docker-publish.yml` follows the flag of the published release: a prerelease
gets its own tag (e.g. `v1.3.0-rc.1`) and the channel tag `alpha`, `beta` or `rc` (from `-alpha`, `-beta`, `-rc` in the
tag), so testers can follow e.g. `ghcr.io/twive-app/eventsub-gateway:beta` – never `latest`. The weekly rebuild
([section 5](#5-workflows)) ignores prereleases – it rebuilds GitHub's *latest* release, and
the channel tags only move with the next prerelease of that channel.

## 5. Workflows

| Workflow                    | Runs on                                                        | Does                                                                                                  |
|-----------------------------|----------------------------------------------------------------|-------------------------------------------------------------------------------------------------------|
| `ci.yml`                    | push to `main`/`dev`, pull requests, by hand, called by others | the checks below                                                                                      |
| `release.yaml`              | pushed tag `v*`                                                | `ci.yml`, then the draft release with binaries ([section 3](#3-creating-a-release))                   |
| `docker-publish.yml`        | published release, push to `dev`, Mondays 00:00 UTC            | `ci.yml`, then the Docker image with SBOM, provenance and vulnerability scan ([below](#image-builds)) |
| `cleanup-images.yaml`       | Sundays 03:00 UTC, by hand                                     | removes old untagged images ([below](#cleanup))                                                       |
| `dependabot-auto-merge.yml` | pull requests of Dependabot                                    | turns on auto-merge for minor and patch updates ([section 8](#8-once-before-the-first-release))       |
| `labels.yml`                | change of `.github/labels.yml` on `main`, by hand              | creates and updates the repository labels                                                             |

### Checks

`ci.yml` (*Continuous Integration*) runs these jobs – their names are the required checks of the branch rules:

- **Typecheck & ESLint:** placeholder version `0.0.0`, ESLint, TypeScript, `bun audit` (runtime dependencies, high or
  worse) and the tests with at least 90 % coverage.
- **Dependency review** and **Commit messages** (commitlint) – pull requests only.
- **Build:** both binaries compiled and smoke-tested against Redis (`--version`, start, healthcheck, SIGTERM) and
  uploaded as workflow artifacts, and the job *Docker Compose*: `compose.yml` with two instances behind Caddy –
  healthy, `/health` and HELLO through Caddy, a clean `docker compose stop`. Skipped when only docs changed – the
  check `Build` still reports.

### Image builds

Besides the release (`vX.Y.Z`, `latest`, see [section 3](#3-creating-a-release)), `docker-publish.yml` builds:

- **`dev`** on every push to `dev`, with the version `<latest tag>-dev.<short sha>`. `skip docker` or `docker skip` in
  the message of the head commit skips it.
- **The latest release again** every Monday at 00:00 UTC with fresh base images: tags `vX.Y.Z` and `latest`.
  Prereleases are not rebuilt – before the first stable release the run finds nothing to rebuild and ends green.

### Cleanup

`cleanup-images.yaml` runs every Sunday at 03:00 UTC and removes untagged image versions from GHCR that are older than
30 days and that no tagged image references – the earlier builds of `dev` and the images replaced by the weekly release
rebuild. Every tagged image (releases, `latest`, `alpha`/`beta`/`rc`, `dev`) stays, including every manifest it
references. Images pulled **by digest** (`…@sha256:…`) of an old build stop working after 30 days – pin release tags
instead.

Run it by hand under *Actions* → *Cleanup images* → *Run workflow* with a different age (`days`) or as a dry run
(`dry_run`), which only lists what would be removed:

```bash
gh workflow run cleanup-images.yaml -f days=7 -f dry_run=true
```

Deleting needs the **Admin** role of this repository on the package: organization → *Packages* → `eventsub-gateway` →
*Package settings* → *Manage Actions access*. If the run fails with `403`, add the repository there with the role
*Admin*.

## 6. When something goes wrong

**The *Release* workflow failed** (or produced a broken draft): fix the cause on `main` (or use a valid tag), then
remove everything the run created and tag again:

```bash
gh release delete v1.2.3 --yes              # the draft, if it was created
git push origin --delete release/v1.2.3     # the release branch, if it was pushed
git push origin --delete v1.2.3             # the remote tag
git tag -d v1.2.3                           # the local tag

git switch main && git pull
git tag -a v1.2.3 -m "v1.2.3"
git push origin v1.2.3
```

**The image build failed after publishing:** fix the cause, then re-run the failed *Docker Publish* run from the
Actions tab (it builds the tag of the release again).

**A published release is broken:** never overwrite it – don't move the tag, don't replace the files. Release a patch
version (`v1.2.4`) with the fix.

## 7. Hotfix

1. Fix via a pull request into `main` – directly, or through `dev` → `main` if `dev` has nothing that shouldn't be
   released yet.
2. Merge `main` back into `dev` (pull request `main` → `dev`) so the fix isn't lost.
3. Tag the patch version on `main` as in [section 3](#3-creating-a-release).

## 8. Once, before the first release

- **Make the package public:** after the first image push, GitHub → organization → *Packages* → `eventsub-gateway` →
  *Package settings* → *Change visibility* → *Public*. Otherwise `docker pull` needs a login.
- **Tag ruleset:** *Settings → Rules → Rulesets → New tag ruleset* for `v*` that restricts creations, updates and
  deletions, with maintainers as the only bypass – only they can start a release.
- **Branch rules:** require the checks *Typecheck & ESLint*, *Commit messages*, *Dependency review* and *Build* (all
  from `ci.yml`) for `dev` and `main`. The *Release* workflow pushes `release/*` branches with the `GITHUB_TOKEN` – no
  ruleset may block creating them.
- **Auto-merge:** *Settings → General → Pull Requests → Allow auto-merge*. `dependabot-auto-merge.yml` turns it on for
  minor and patch updates of Dependabot, which then merge into `dev` once the required checks are green – so the
  branch rules of `dev` above must be in place first, or they would merge at once.
- **Labels:** run *Labels* (`labels.yml`) once by hand – it creates the labels of `.github/labels.yml` that
  `dependabot.yml` and the issue forms use. Afterward it runs on every change of that file on `main`.
- **Security:** *Settings → Security* (Advanced Security / Code security): enable the dependency graph (the dependency
  review needs it), Dependabot alerts and private vulnerability reporting (`SECURITY.md` links to it).

## 9. Checklist

- [ ] Pull request `dev` → `main` merged, all checks green
- [ ] `main` pulled locally, tag `vX.Y.Z` created and pushed
- [ ] *Release* workflow green (checks included), branch `release/vX.Y.Z` exists
- [ ] Draft has `eventsub-gateway-linux-x64`, `eventsub-gateway-linux-arm64`, `checksum.txt`; prerelease flag correct
- [ ] Release notes written (features, fixes, breaking changes, new variables)
- [ ] Draft published
- [ ] *Docker Publish* workflow green
- [ ] `docker run --rm ghcr.io/twive-app/eventsub-gateway:vX.Y.Z --version` prints the version (and `latest` for a
  stable release)
- [ ] Binary from the release: checksum ok, `--version` prints the version, `gh attestation verify` succeeds
- [ ] Hotfix only: `main` merged back into `dev`
