# EventSub Gateway (twive.app)

A service (MIT, GitHub org `twive-app`) that does the Twitch EventSub work for apps: every app connects
with its client id and secret over one WebSocket, the gateway creates a conduit for it, subscribes every user who
authorizes the app, receives the events as webhooks and forwards them as `DISPATCH` – with sessions, sequence numbers,
RESUME and a replay buffer. TypeScript on **Bun** (runtime, package manager, bundler – no Node.js or npm), Redis as
the only datastore.

Answer in the language the user writes in. Code, comments, commit messages and repository docs are always
**English**. This file and `.claude/skills/` are committed: the maintainer and contributors working with Claude Code
use them.

## Where things are described

| Topic                                          | Document                                                               |
|------------------------------------------------|------------------------------------------------------------------------|
| What the gateway does, links to the docs       | `README.md`                                                            |
| Cloud, self-hosting, configuration, protocol   | https://docs.twive.app – repository `twive-app/docs`, checked out next |
|                                                | to this one as `../docs`                                               |
| The example client                             | `examples/eventsub-gateway-client.mjs`                                 |
| Setup for contributors, commits, pull requests | `.github/CONTRIBUTING.md`                                              |
| Structure and code conventions                 | `.github/CODEBASE.md` – an overview; the rules are in the skills below |
| Versions, releases, workflows                  | `.github/RELEASING.md`                                                 |

A change that users, operators or contributors notice updates the matching document **in the same change**.

## Skills – read the matching one before you start

| Skill               | Read it before …                                                                                    |
|---------------------|-----------------------------------------------------------------------------------------------------|
| `project-structure` | creating, renaming, moving or splitting a file – naming rule, suffixes, tree, where new code goes   |
| `code-conventions`  | writing or reviewing TypeScript – beans, explicit types, formatting, logging, HTTP, config, Redis   |
| `testing`           | writing or fixing tests – unit tests, flows against `TwitchMockup`, integration tests against Redis |
| `gateway-protocol`  | touching `src/gateway/` or anything clients see – opcodes, close codes, sessions, RESUME, events    |
| `twitch-eventsub`   | touching `src/twitch/` – credentials, conduits, the webhook, scope rules, subscriptions, rate limit |
| `build-and-release` | touching the Dockerfile, `compose.yml`, `pelican/`, `.github/`, `src/index.ts` or the version       |

## Commands

```bash
bun install                 # dependencies (bun.lock is committed) + git hooks (husky)
bun run dev                 # watch mode – needs a .env (cp .env.example .env) and a Redis on localhost:6379
bun run typecheck           # tsc --noEmit – must pass
bun run lint:check          # ESLint on src/ and test/ – must pass with 0 errors; lint:fix fixes what it can
bun run test                # unit tests and flows; integration tests only with TEST_REDIS_URL (see `testing`)
bun run lint:commits        # commitlint for origin/dev..HEAD
bun run build               # bundle to out/ – releases compile one executable instead (see `build-and-release`)
docker compose up --build   # Redis + gateway built from the checkout
```

After every change: `typecheck`, `lint:check` and `test`. TypeScript stays on 6.0.3 until typescript-eslint supports
TypeScript 7.

## Hard rules

- **Beans:** every class with state or behaviour is a `@Bean()`; dependencies via `@Autowired()` with `import type`,
  the property name is the camelCase class name. A new bean file goes into `src/Main.ts` – the import order is the
  startup order, `HttpServer` last. Constructors have no side effects.
- **Boundaries:** `core/` imports no feature; between `twitch/`, `gateway/` and `health/` only `import type` (except
  `gateway/GatewayProtocol.ts`). Redis only in `…Store` beans with keys from `RedisKeys`, Twitch HTTP only in
  `TwitchClient`, `process.env` only in `ConfigManager` (and the CLI in `src/index.ts`).
- **Types:** explicit types everywhere, no `any`, no `eslint-disable`. Twitch types come from `twitch-dev-types` – add
  missing ones there, never declare them locally.
- **State:** everything that must survive a restart lives in Redis; in memory only sockets, per-socket bookkeeping and
  caches. Any number of instances share one Redis database: work that may run only once takes a lock
  (`LockService`), instances reach each other only through their inbox (`InstanceManager.send`).
- **Secrets:** never log, store or print client secrets, tokens or the webhook secret in plain text. Never read,
  print or commit `.env` or other real credentials.
- **Public API:** the protocol (`GatewayProtocol.ts` + its reference on docs.twive.app) and the environment variables
  are public – add, never renumber or rename. Breaking changes go into the *Upgrade notes* of the pull request.
- **Version:** `package.json` keeps `"version": "0.0.0"`; releases take the version from the git tag.

## Git workflow

- **The user commits and pushes.** Never run `git commit`, `git push` or anything that stages files unless the user
  explicitly asks for it.
- Before giving commit commands, check `git status` and `git log` – list only what isn't committed yet.
- End every answer that changed files with the matching commands, one commit per logical change:
  ```bash
  git add src/twitch/eventsub/EventSubScopeRules.ts test/unit/twitch/eventsub/EventSubScopeService.test.ts
  git commit -m "feat(EventSub): subscribe to channel.example for moderators"
  ```
- Commit messages: conventional commits with the Angular types (`feat`, `fix`, `perf`, `refactor`, `style`, `test`,
  `docs`, `build`, `ci`, `chore`, `revert`), scope in PascalCase (`Gateway`, `EventSub`, `Redis`, `Config`,
  `Docker`, …), lower case after the colon, header ≤ 120 characters, no `!` and no `BREAKING CHANGE:` footer.
  Husky runs commitlint on every commit and `eslint --fix` on staged files in `src/` and `test/`.
- Branches start from `dev`; pull requests go against `dev` and are merged with a merge commit.
- macOS is case-insensitive: when a path only changes case, run `git rm -r --cached <old path>` before
  `git add <new path>`, otherwise git keeps the old casing.
- `CLAUDE.md` and `.claude/skills/` are committed – a rule is written once, in its skill; `.github/CODEBASE.md` gives
  an overview and links to the skills. When a rule changes, change the skill; when a skill or one of its sections is
  added, renamed or removed, update `CODEBASE.md` too.
  `.claude/settings.local.json` stays local.
