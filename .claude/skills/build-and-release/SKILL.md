---
name: build-and-release
description: How the EventSub Gateway is built, shipped and released – the CLI in src/index.ts, the compiled executable, the Dockerfile on distroless, compose.yml, the Pelican egg, the GitHub workflows and their required checks, Dependabot, versions from tags, image tags and the release process. Use when touching the Dockerfile, compose.yml, pelican/, .github/, src/index.ts, package.json (version, engines, scripts) or when cutting a release.
---

# Build and release

The full maintainer process is in `.github/RELEASING.md`, the operator docs on docs.twive.app (`self-hosting/`,
`operations/` in the repository `twive-app/docs`). This skill is the summary for changing those parts – keep both in
sync with it. Configuration options are in `code-conventions`.

## Versions

- `package.json` always keeps `"version": "0.0.0"` – CI fails otherwise. The version comes **only from the git tag**
  `vX.Y.Z` (prereleases `-alpha.N`, `-beta.N`, `-rc.N`); `release.yaml` and `docker-publish.yml` write it while
  building. Images from `dev` report `<latest tag>-dev.<short sha>`, local builds `0.0.0`.
- Which bump (`.github/RELEASING.md` section 1): a protocol break, a removed or renamed variable, a changed default or
  a raised `clusterProtocol` (the notes tell operators to stop every instance first) = major; additions = minor;
  fixes and dependency updates = patch.
- Bun is pinned in `engines.bun` **and** `ARG BUN_VERSION` of the `Dockerfile` – bump both (`setup-bun` reads
  `package.json`; Dependabot doesn't update either).

## CLI (`src/index.ts`)

`src/index.ts` looks at `process.argv[2]` **before** loading any bean:

- `healthcheck` → `GET /health` on `127.0.0.1:<SERVER_PORT>` (or `SERVER_HOST` if it isn't a wildcard), read straight
  from the environment, exit 0 on 200 – Docker runs it every 30 seconds, so it stays tiny.
- `--version` → the embedded version; anything else → usage, exit 1.
- no argument → `await import("./Main.ts")`: every bean, then `@MainClass` starts the lifecycle.

## Build: one executable

```bash
bun build src/index.ts --compile --target=<bun-linux-x64-baseline|bun-linux-arm64> \
    --minify-whitespace --minify-syntax --sourcemap --outfile gateway
```

- **Never `--minify-identifiers` or `--minify`**: bean tokens are class and property names.
- `--sourcemap` is embedded, so stack traces point to `src/`. `--bytecode` doesn't work.
- Release binaries: `eventsub-gateway-linux-x64`, `eventsub-gateway-linux-arm64` and `checksum.txt`.

## Image (`Dockerfile`)

- Build stage on `$BUILDPLATFORM` (`oven/bun:<BUN_VERSION>-slim` – glibc like the runtime image; built on Alpine,
  the executable needs the musl loader and fails with `exec /app/gateway: no such file or directory`):
  `bun install --frozen-lockfile --ignore-scripts`, `bun run typecheck`, `ARG VERSION` → `bun pm pkg set version`,
  cross-compile by `$TARGETARCH` – multi-arch without QEMU.
- Final stage `gcr.io/distroless/cc-debian13:nonroot`: only `/app/gateway`, `USER nonroot`, `TZ=UTC`,
  `EXPOSE 3000 3001`, `STOPSIGNAL SIGTERM`, `HEALTHCHECK CMD ["/app/gateway", "healthcheck"]` – no shell, no `RUN`.
- PID 1 is the gateway: SIGTERM runs the shutdown hooks (RECONNECT + 1012, sessions stay resumable). No `tini`.
- `.dockerignore` is an allowlist (`package.json`, `bun.lock`, `tsconfig.json`, `src/`).
- Image: `ghcr.io/twive-app/eventsub-gateway`; tags on docs.twive.app → `operations/updating` → Image tags.

## `compose.yml` and the Pelican egg

- `compose.yml`: an `x-common` block with the number of `instances`, commented gateway settings and the Redis choice
  (`REDIS_HOST` empty in `.env` → the bundled `redis` service), then the services: `eventsub-gateway` (no
  `container_name` and no `ports` so it can scale – `deploy.replicas: *instances`, `TRUSTED_PROXIES` of the compose
  network, read-only with tmpfs, healthcheck), `loadbalancer` (Caddy, publishes both ports on `127.0.0.1` – the
  host ports from `SERVER_PORT`/`GATEWAY_PORT` in `.env`, inside the containers fixed `3000`/`3001` –, mounts the
  `Caddyfile` next to it – dynamic A upstreams of the service, `least_conn`) and `redis` with AOF. Operators
  download `compose.yml` and `Caddyfile` together (docs.twive.app → `self-hosting/docker-compose`). Dependabot updates the Caddy
  and Redis images. Renaming a service orphans the container of existing installs (`--remove-orphans`, mention it in
  the release notes). A value under `environment` overrides `.env` – an empty one would hide the `.env` value.
- `pelican/egg-eventsub-gateway.yaml`: every operator variable (`env_variable`, default, rules, `user_editable`), the
  primary allocation as `SERVER_PORT`; see docs.twive.app → `self-hosting/pelican`.

## Workflows (`.github/workflows/`)

| Workflow                    | Runs on                                                       | Does                                                                                    |
|-----------------------------|---------------------------------------------------------------|-----------------------------------------------------------------------------------------|
| `ci.yml`                    | push to `main`/`dev`, pull requests, by hand, `workflow_call` | the checks below                                                                        |
| `release.yaml`              | pushed tag `v*`                                               | `ci.yml`, branch `release/vX.Y.Z`, binaries + checksums + provenance, **draft** release |
| `docker-publish.yml`        | published release, push to `dev`, Mondays 00:00 UTC           | `ci.yml`, image with SBOM, provenance and Trivy scan (→ Security tab)                   |
| `cleanup-images.yaml`       | Sundays 03:00 UTC, by hand                                    | removes untagged images older than 30 days                                              |
| `dependabot-auto-merge.yml` | Dependabot pull requests                                      | auto-merge (merge commit) for minor and patch updates                                   |
| `labels.yml`                | change of `.github/labels.yml` on `main`, by hand             | syncs the labels, never deletes others                                                  |

`ci.yml` jobs – **their names are the required checks of the branch rules, don't rename them**:

- *Typecheck & ESLint*: placeholder version `0.0.0`, ESLint, TypeScript, `bun audit --prod --audit-level=high`, tests
  with coverage against a Redis service (total ≥ 90 % of functions and lines, checked with awk – Bun's
  `coverageThreshold` is per file).
- *Dependency review* (high vulnerabilities, copyleft licenses) and *Commit messages* (commitlint, not for
  Dependabot) – pull requests only.
- *Build*: both binaries compiled and smoke-tested against Redis (`--version`, start, `healthcheck`, SIGTERM),
  skipped when only docs changed – the check still reports. It also waits for the job *Docker Compose*:
  `compose.yml` with the image built from the checkout, `--scale eventsub-gateway=2` behind Caddy and the bundled
  Redis – both instances `healthy`, `GET /health` through Caddy reaches both `instanceId`s, a WebSocket gets HELLO,
  `docker compose stop` ends both with exit code 0 and "All shutdown hooks completed" (logs on failure). It runs only
  when `src/`, `package.json`, `bun.lock`, `Dockerfile`, `.dockerignore`, `compose.yml`, `Caddyfile` or `ci.yml`
  change (output `compose` of the `changes` job).

Rules for workflows:

- Actions are referenced by the **major tag** of their newest release (`actions/checkout@v7`); an action without a
  `vN` tag gets its full version tag. Find tags with `git ls-remote --tags --refs https://github.com/<owner>/<repo>`.
  Dependabot updates them. The `twive-app` organization only allows actions from GitHub, verified creators and a
  pattern list – a new third-party action may have to be added there by a maintainer.
- Every workflow that publishes or deletes something has `if: github.repository_owner == 'twive-app'`; every job has a
  `timeout-minutes`.
- `skip docker` or `docker skip` in the head commit of a push to `dev` skips the image build.
- Check workflows with `actionlint`.

## Dependabot (`.github/dependabot.yml`)

Weekly on Monday against `dev`: `bun` (minor and patch grouped per production/development, TypeScript majors
ignored), `docker-compose` (the Redis image), `github-actions` – labelled `dependencies` (+ `deployment`/`ci`).
Minor and patch updates are merged automatically once the required checks are green. The Bun version and the
distroless base are not covered (the weekly rebuild picks up a new base image).

## Release in short

Pull request `dev` → `main` (checks green, merge commit) → on `main`: `git tag -a vX.Y.Z -m "vX.Y.Z"` and
`git push origin vX.Y.Z` → review the draft and write the notes (features, fixes, upgrade notes) → publish →
`docker-publish.yml` builds `vX.Y.Z` and `latest` → check `--version` of image and binary. Failures and hotfixes:
`.github/RELEASING.md`. Only maintainers tag.

## Verifying changes here

`bun run typecheck && bun run lint:check && bun run test`; `docker build -t eventsub-gateway:local .` (also
`--platform linux/arm64`); `docker compose up --build`: healthy, `GET /health`, the version in the start log,
`docker compose stop eventsub-gateway` runs the shutdown hooks.
