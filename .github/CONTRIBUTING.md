# Contributing Guide

Welcome to **EventSub Gateway**, a part of *[twive.app](https://twive.app)*! Thanks for wanting to help.

The gateway is a self-hosted service written in TypeScript on [Bun](https://bun.com): it receives Twitch EventSub
webhooks through one conduit per application, subscribes authorized users automatically and forwards every event over a
WebSocket to the application's clients. [Redis](https://redis.io) is its only datastore. To run it from source you need
Bun and a Redis – to try it end to end also a Twitch application.

Every contribution is welcome – a bug report, a fix, a feature, a better explanation in the docs or a review. You may
work with AI tools like Claude Code, too.

- [Ways to contribute](#ways-to-contribute)
- [Set up the project](#set-up-the-project)
- [Make a change, step by step](#make-a-change-step-by-step)
- [Commit messages](#commit-messages)
- [Typical changes](#typical-changes)
- [What happens after you open a pull request](#what-happens-after-you-open-a-pull-request)
- [Working with Claude and other AI tools](#working-with-claude-and-other-ai-tools)
- [Getting help](#getting-help)
- [Further reading](#further-reading)

Please follow our [Code of Conduct](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODE_OF_CONDUCT.md).

## Ways to contribute

| You want to …                        | Do this                                                                                                                                                                                                        |
|--------------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| report something that doesn't work   | open a [bug report](https://github.com/twive-app/eventsub-gateway/issues/new?template=bug_report.yml) – with the version, logs and how to reproduce it                                                         |
| suggest a feature or a change        | open a [feature request](https://github.com/twive-app/eventsub-gateway/issues/new?template=feature_request.yml) – the problem first, then your idea                                                            |
| report wrong or missing Twitch types | open an issue in [twitch-dev-types](https://github.com/twive-app/twitch-dev-types/issues/new/choose) – the gateway takes every Twitch type from there                                                          |
| fix or build something yourself      | [make a change](#make-a-change-step-by-step) and open a pull request                                                                                                                                           |
| find something to work on            | look for issues labeled [`good first issue`](https://github.com/twive-app/eventsub-gateway/labels/good%20first%20issue) or [`help wanted`](https://github.com/twive-app/eventsub-gateway/labels/help%20wanted) |
| help without writing code            | review open pull requests, try the `dev` image (`ghcr.io/twive-app/eventsub-gateway:dev`) or improve the docs                                                                                                  |
| report a security issue              | **don't open an issue** – follow the [Security Policy](https://github.com/twive-app/eventsub-gateway/blob/main/.github/SECURITY.md)                                                                            |

For larger changes (a new feature, a protocol change, refactorings across several files) please open a feature request
first, so we can agree on the approach before you spend time on it.

## Set up the project

You need [Bun](https://bun.com) – the exact version is pinned in `engines.bun` of
[`package.json`](https://github.com/twive-app/eventsub-gateway/blob/main/package.json) –, [Git](https://git-scm.com)
and [Docker](https://www.docker.com) (or a local Redis ≥ 7.2). New to forks and pull requests? GitHub explains them in
[Contributing to a project](https://docs.github.com/en/get-started/exploring-projects-on-github/contributing-to-a-project).

1. [Fork](https://github.com/twive-app/eventsub-gateway/fork) the repository and clone your fork:
   ```bash
   git clone https://github.com/<your-name>/eventsub-gateway.git
   cd eventsub-gateway
   ```
2. Install the dependencies:
   ```bash
   bun install
   ```
   This also sets up two git hooks: before every commit, ESLint fixes the staged files in `src/` and `test/` and stops
   the commit on errors it can't fix; every commit message is checked with commitlint.
3. Create your configuration and fill in the `REQUIRED` block (see
   [Configuration](https://github.com/twive-app/eventsub-gateway/blob/main/docs/CONFIGURATION.md)) –
   `TWITCH_WEBHOOK_SECRET` can be generated with `openssl rand -hex 32`:
   ```bash
   cp .env.example .env
   ```
4. Start a Redis on `localhost:6379` – the one in `compose.yml` publishes no port. Use the same image tag as
   `compose.yml`:
   ```bash
   docker run -d --name twive-redis-dev -p 127.0.0.1:6379:6379 redis:8.10.3-alpine
   ```
5. Start the gateway in watch mode – clients connect to `ws://localhost:3001`:
   ```bash
   bun run dev
   ```

To get real events from Twitch, the gateway needs a tunnel like every gateway on your own computer, and to try it, the
example client and the Twitch CLI help. Both are described in the setup guide – use `http://localhost:3000` and
`ws://localhost:3001` instead of your domain:

- [On your own computer](https://github.com/twive-app/eventsub-gateway/blob/main/docs/SETUP.md#on-your-own-computer) –
  the tunnel and `TWITCH_WEBHOOK_CALLBACK_URL`
- [Check that everything works](https://github.com/twive-app/eventsub-gateway/blob/main/docs/SETUP.md#6-check-that-everything-works)
  – the example client and test webhooks with the Twitch CLI

**Commands:**

| Command                     | What it does                                                                                     |
|-----------------------------|--------------------------------------------------------------------------------------------------|
| `bun run dev`               | starts the gateway and restarts it on every change (`bun --watch src/index.ts`)                  |
| `bun run start`             | starts the gateway from source (`bun src/index.ts`)                                              |
| `bun run typecheck`         | checks the types (`tsc --noEmit`)                                                                |
| `bun run lint:check`        | checks the code style with ESLint – `bun run lint:fix` fixes most of it                          |
| `bun run test`              | unit, flow and integration tests – the integration tests need a Redis, see below                 |
| `bun run lint:commits`      | checks your commit messages since `origin/dev`                                                   |
| `bun run build`             | bundles to `out/index.js` (`bun out/index.js` runs it) – releases compile one executable instead |
| `docker compose up --build` | Redis + gateway in Docker, built from your checkout                                              |

Never commit your `.env` or change the version in `package.json` – it stays `0.0.0`, releases take the version from
the tag.

## Make a change, step by step

1. **Create a branch** from `dev` – `main` is the release branch –, e.g. `git switch -c fix-resume-after-restart`. One
   topic per branch and pull request.
2. **Find the place** for your change: the
   [Codebase Structure](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md) describes the
   folders, the naming rule, the conventions and
   [where new code goes](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md#where-does-new-code-go).
   For a configuration option, an EventSub type or a protocol change, see [typical changes](#typical-changes).
3. **Write the code and its tests.** Everything with rules gets a unit test; code whose correctness lives in Redis an
   integration test – how the tests are built is in the
   [Codebase Structure](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md#tests).
4. **Check your work** – all of them must pass without errors:
   ```bash
   bun run typecheck
   bun run lint:check
   bun run test
   ```
   Without `TEST_REDIS_URL` the integration tests are skipped. To run them, start a separate Redis – they use their
   own key prefix, but never point them at a Redis with data you need:
   ```bash
   docker run --rm -d --name redis-test -p 6380:6379 redis:8.10.3-alpine
   TEST_REDIS_URL=redis://localhost:6380/0 bun run test
   ```
5. **Update the docs** where users, operators or contributors notice the change – `README.md`, `docs/` or `.github/`.
6. **Commit** with a conventional commit message – see [the next section](#commit-messages).
7. **Push** your branch to your fork and **open a pull request** against `dev` of `twive-app/eventsub-gateway`. Fill
   in the template – what changes, how you tested it and, if clients or operators have to do something, the upgrade
   notes. Open it as a *Draft* while you're still working on it.

## Commit messages

Every commit follows the [conventional commits](https://www.conventionalcommits.org) format with the
[Angular types](https://github.com/conventional-changelog/commitlint/tree/master/%40commitlint/config-angular):

```
<type>(<Scope>): <what you did>
```

| Type                             | Use it when …                                                         |
|----------------------------------|-----------------------------------------------------------------------|
| `feat`                           | you add something: an event, a field, an option, an endpoint          |
| `fix`                            | you fix a bug                                                         |
| `perf`                           | you make something faster without changing what it does               |
| `refactor`, `style`              | you restructure or reformat code without changing what it does        |
| `test`                           | you only add or change tests                                          |
| `docs`                           | you only change documentation                                         |
| `build`, `ci`, `chore`, `revert` | dependencies and the build, workflows, maintenance, a reverted commit |

- The **scope** is optional and in PascalCase – the area you changed, e.g. `Gateway`, `EventSub`, `Redis`, `Config`,
  `Docker`: `feat(Gateway): add …`, `fix(EventSub): …`, `docs(Setup): …`.
- The header has at most 120 characters, in English, lower case after the colon.
- A change that clients or operators have to follow (a protocol change, a renamed environment variable) goes into the
  *Upgrade notes* of your pull request – the maintainers call it out in the release notes.

Pull requests are merged with a merge commit, so every commit lands on `dev` as it is – the git hook checks each
message when you commit, and the CI checks every commit of your pull request again. To fix a message:
`git commit --amend` for the last commit, `git rebase -i` for older ones, then `git push --force` to your branch.

## Typical changes

### Adding a configuration option

The gateway is configured only through environment variables. A new option needs all of:

1. a field in the schema in `src/core/config/ConfigSchema.ts` with a sensible `.default()` (or `required: true` in its
   mapping if there is no sensible default)
2. an entry in `envMappings` in `src/core/config/EnvMapping.ts` (`SECTION_KEY` in upper snake case, the parser –
   `text`, `integer`, `decimal`, `flag` or `list` –, `file: true` for secrets that may also come from `<NAME>_FILE`)
3. the variable with a short comment and its default in
   [`.env.example`](https://github.com/twive-app/eventsub-gateway/blob/main/.env.example) – a test checks that every
   variable there has a mapping and the other way round
4. a row in [`docs/CONFIGURATION.md`](https://github.com/twive-app/eventsub-gateway/blob/main/docs/CONFIGURATION.md)
5. a variable in the
   [Pelican egg](https://github.com/twive-app/eventsub-gateway/blob/main/pelican/egg-eventsub-gateway.yaml)
6. in `compose.yml` only as a commented example in the `x-common` block, if operators commonly set it

### Supporting a new EventSub type or scope

The types come from [twitch-dev-types](https://github.com/twive-app/twitch-dev-types) – add them there first. In the
gateway it's a rule in `EventSubScopeRules.ts` with the highest version Twitch offers, and a test:
[EventSub](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md#eventsub) in the Codebase
Structure.

### Changing the protocol

The protocol is public API: `src/gateway/GatewayProtocol.ts` and
[`docs/GATEWAY.md`](https://github.com/twive-app/eventsub-gateway/blob/main/docs/GATEWAY.md) always change together.
New opcodes, close codes, events and fields are added – existing numbers and names never change; a test fails when
the tables in `docs/GATEWAY.md` don't match the code. Update `examples/eventsub-gateway-client.mjs` when clients have
to react, and describe it in the upgrade notes.

## What happens after you open a pull request

1. **Checks** run automatically – *Typecheck & ESLint* (also the dependency audit and the tests, which need at least
   90 % coverage of `src/` in total), *Build* (both executables compiled and smoke-tested, `compose.yml` started with
   two instances), *Commit messages* and the *Dependency review* (no new dependency with a known vulnerability or a
   copyleft license). Red checks show what to fix.
2. **Review:** a maintainer looks at the change and may ask for changes.
3. **Merge:** into `dev` with a merge commit. The `dev` image (`ghcr.io/twive-app/eventsub-gateway:dev`) contains it a
   few minutes later.
4. **Release:** the maintainers release `dev` through `main` from time to time – your change is in the release notes
   of the next version.

## Working with Claude and other AI tools

**Yes, you may use AI** – [Claude Code](https://code.claude.com/docs) or any other assistant.

**Claude Code knows the project:** [`CLAUDE.md`](https://github.com/twive-app/eventsub-gateway/blob/main/CLAUDE.md)
is loaded in every session – what the gateway is, the commands and the hard rules. For the details, Claude reads the
skill of the area it works in:

| Skill               | Covers                                                                    |
|---------------------|---------------------------------------------------------------------------|
| `project-structure` | naming rule, file tree, where new code goes                               |
| `code-conventions`  | beans, explicit types, formatting, logging, configuration, Redis          |
| `testing`           | unit tests, flows against `TwitchMockup`, integration tests against Redis |
| `gateway-protocol`  | opcodes, close codes, sessions and RESUME, changing the protocol          |
| `twitch-eventsub`   | conduits, the webhook, scope rules, subscriptions                         |
| `build-and-release` | CLI, Docker image, compose, Pelican egg, workflows, releases              |

They live in [`.claude/skills/`](https://github.com/twive-app/eventsub-gateway/tree/main/.claude/skills) and hold the
detailed rules that the [Codebase Structure](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md)
summarizes – with another assistant, point it to the skills and this guide. When your change alters a rule, a name or
the structure, update the skill (and the Codebase Structure or `CLAUDE.md` where they mention it). Your personal
`.claude/settings.local.json` is ignored by git.

**You stay responsible:**

- You are the author of the pull request. Read every change and test it – you should be able to explain it in the
  review.
- Keep it small: one topic, nothing the task doesn't need. `package.json`, configs and workflows only when that is the
  topic.
- Never paste client secrets, tokens, your `.env` or other credentials into a prompt.
- Tick the AI checkbox in the pull request template. It isn't held against you – it helps the review.
  `Co-Authored-By` lines of your tool are fine.

## Getting help

Stuck or unsure? Ask in your issue or pull request – there are no wrong questions. For questions about Twitch EventSub
itself, the [Twitch Developer Forums](https://discuss.dev.twitch.com) and the
[Twitch Dev Docs](https://dev.twitch.tv/docs/eventsub/) are the better place.

## Further reading

- [Codebase Structure](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md) – folders, naming,
  beans, formatting, logging, Redis, EventSub
- [Gateway](https://github.com/twive-app/eventsub-gateway/blob/main/docs/GATEWAY.md) – the protocol clients speak
- [Setup guide](https://github.com/twive-app/eventsub-gateway/blob/main/docs/SETUP.md) and
  [Configuration](https://github.com/twive-app/eventsub-gateway/blob/main/docs/CONFIGURATION.md) – running the gateway
- [Releasing](https://github.com/twive-app/eventsub-gateway/blob/main/.github/RELEASING.md) – versions and releases
  (for maintainers)
- [Security Policy](https://github.com/twive-app/eventsub-gateway/blob/main/.github/SECURITY.md)
- [Code of Conduct](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODE_OF_CONDUCT.md)
