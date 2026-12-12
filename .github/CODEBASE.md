# Codebase Structure

This document gives an overview of the codebase: the folders, the most important rules and where to find the details.
The detailed rules live in the **skills** in [`.claude/skills/`](../.claude/skills) – Claude Code reads them while it
works, and they are plain Markdown you can read here on GitHub as well. Each section below sums up the essentials and
links to its skill. Much of it is checked by ESLint (`bun run lint:check`); the workflow is described in the
[Contributing Guide](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CONTRIBUTING.md).

| Skill                                                               | Details on                                                       |
|---------------------------------------------------------------------|------------------------------------------------------------------|
| [`project-structure`](../.claude/skills/project-structure/SKILL.md) | naming rule, suffixes, every file of `src/`, where new code goes |
| [`code-conventions`](../.claude/skills/code-conventions/SKILL.md)   | beans, types, formatting, logging, HTTP, configuration, Redis    |
| [`testing`](../.claude/skills/testing/SKILL.md)                     | unit tests, flows, integration tests, docs tests, mockups        |
| [`gateway-protocol`](../.claude/skills/gateway-protocol/SKILL.md)   | how the WebSocket protocol is built and changed safely           |
| [`twitch-eventsub`](../.claude/skills/twitch-eventsub/SKILL.md)     | credentials, conduits, webhook, scope rules, rate limit          |
| [`build-and-release`](../.claude/skills/build-and-release/SKILL.md) | CLI, executable, Docker image, workflows, releases               |

**NOTE**: When you change the structure or one of the rules, update its skill in the same pull request – and this
overview when a section or a skill is added, renamed or removed.

## Directory and Files

```
src/
├── index.ts           entry point: the CLI commands (healthcheck, --version), then imports Main.ts
├── Main.ts            every bean file in startup order; Main starts the lifecycle
├── core/              framework and infrastructure, knows no feature: bean (the DI container), config, error, http,
│                      instance (id, sign of life, inbox), lock (locks on Redis), logging, metrics, process, proxy,
│                      redis
├── twitch/            everything that talks to Twitch – TwitchClient makes every Helix/OAuth call
│   ├── app/           applications: credentials and tokens, setup, bot user, conduit check, token renewal, cleanup
│   └── eventsub/      webhook, conduit, subscriptions (per user and public), scope rules, subscription limit
├── gateway/           the WebSocket gateway: protocol, server, opcode handlers
│   ├── connection/    open sockets, their authentication and limits, their state in Redis
│   └── session/       sessions, replay buffer, dispatching events
└── health/            GET /health, the health push, GET /metrics
```

Every file with one line: the [tree in `project-structure`](../.claude/skills/project-structure/SKILL.md#tree).

`src/index.ts` handles the CLI commands without loading the gateway. Only to start it imports `src/Main.ts`, which
imports every bean file **in startup order** (core → twitch → gateway → health, `HttpServer` last) – a new bean file
goes into that list.

## Naming Conventions

**File name = class name = folder prefix + optional subject + role suffix** – `gateway/session/SessionStore.ts`,
`twitch/eventsub/EventSubConduitManager.ts`. Folders are singular and lower case; the suffix says the role
(`…Controller`, `…Store`, `…Manager`, `…Service`, …). The suffix tables and the exceptions:
[`project-structure` → The naming rule](../.claude/skills/project-structure/SKILL.md#the-naming-rule).

### Where does new code go?

An HTTP endpoint is a `@Route` in a `…Controller`, a client opcode an `@OpCode` method in `GatewayHandler`, a Twitch
API call a method in `TwitchClient`, a recurring job a `@Cron` method, a new Redis key a builder in `RedisKeys` and the
store that owns it. Everything else:
[`project-structure` → Where does new code go?](../.claude/skills/project-structure/SKILL.md#where-does-new-code-go)

## Dependency Rules

- `core` imports nothing from `twitch`, `gateway` or `health`; between the features only `import type` + `@Autowired`
  (`gateway/GatewayProtocol.ts` may be imported anywhere).
- **Redis only in `…Store` classes**, **Twitch HTTP only in `TwitchClient`**, `process.env` only in `ConfigManager`.
- Events reach clients only through `SessionDispatcher.dispatch(clientId, eventName, data)`.

Details: [`project-structure` → Dependency rules](../.claude/skills/project-structure/SKILL.md#dependency-rules).

## Beans

Every class with state or behavior is a `@Bean()` of the small container in `src/core/bean/`; other beans come in
through `@Autowired()` (property name = class name in camelCase, imported with `import type`). Constructors stay free
of side effects – that work goes into `@PostConstruct()`. All decorators:
[`code-conventions` → Beans](../.claude/skills/code-conventions/SKILL.md#beans).

## Types and Exports

Everything that can carry a type annotation has one (`const port: number = 3000;`), no `any`, never `eslint-disable`;
`export` only what another file imports, `public` only what is used outside the class. The exceptions and the rest:
[`code-conventions` → Explicit types](../.claude/skills/code-conventions/SKILL.md#explicit-types-checked-by-eslint) and
[Exports, visibility and comments](../.claude/skills/code-conventions/SKILL.md#exports-visibility-and-comments).

## Formatting

ESLint checks quotes, spacing, trailing commas and the line length (120 characters). Object literals have one property
per line, and a line that is too long is wrapped by a few rules – with examples in
[`code-conventions` → Formatting](../.claude/skills/code-conventions/SKILL.md#formatting).

## Logging and Errors

`this.logger.<level>(MODULE, message, fields?, error?)`: a short message without ids, the ids in the fields – the id
of the subject first as `id`, then `app`. Errors go along as the last argument and are redacted. **Never log or store
client secrets or tokens in plain text.** Modules, field names and levels:
[`code-conventions` → Logging](../.claude/skills/code-conventions/SKILL.md#logging).

## HTTP and Redis

Routes answer errors with `HttpErrorResponse.format()`, the client address comes from `ProxyService`. Redis is the
only datastore, shared by every instance – every key from `RedisKeys`, never `MULTI`/`EXEC`, work that may run only
once in a lock, messages between instances through their inbox. Details:
[`code-conventions` → HTTP](../.claude/skills/code-conventions/SKILL.md#http-and-twitch-calls) and
[Redis](../.claude/skills/code-conventions/SKILL.md#redis) (with the list of every key).

## Tests

Tests live in `test/` and run with `bun run test` – without Twitch or network; only the integration tests need a
Redis (`TEST_REDIS_URL`, see the Contributing Guide).

```
test/
├── helpers.ts    loadConfig(), provideBean(); registers a MetricsRegistry every test can count with
├── mockups/      stand-ins: TwitchMockup, RedisClientMockup, LockStoreMockup, AppAuthFailureStoreMockup,
│                 TwitchRateLimitStoreMockup, GatewayMockup, ConfigManagerMockup, LoggerMockup, WebSocketMockup
├── unit/         one class at a time, same structure as src/ (unit/twitch/eventsub/EventSubScopeService.test.ts)
├── flows/        the gateway as a whole against TwitchMockup (setup, authorization, public subscriptions, conduit
│                 check, Redis loss, cleanup, subscription limit, rate limit, metrics)
├── integration/  the Redis code against a real Redis, same structure as src/ – TestRedis.ts connects
└── docs/         the docs against the code: the src/ tree of the project-structure skill
```

A bug fix comes with a test that fails without it. How to write each kind, with examples:
[`testing`](../.claude/skills/testing/SKILL.md).

## EventSub

Twitch types and endpoints come from [`twitch-dev-types`](https://github.com/twive-app/twitch-dev-types) – add
missing ones there. A new subscription type or scope is a rule in `twitch/eventsub/EventSubScopeRules.ts` with the
highest version Twitch offers, plus a test:
[`twitch-eventsub` → Adding a subscription type or scope](../.claude/skills/twitch-eventsub/SKILL.md#adding-a-subscription-type-or-scope).

Every Helix call names its priority (`interactive` when a client or HTTP caller waits, otherwise `background`) and
goes through the app's request bucket in Redis:
[`twitch-eventsub` → Twitch's rate limit](../.claude/skills/twitch-eventsub/SKILL.md#twitchs-rate-limit).

The WebSocket protocol is public API – how to change it:
[`gateway-protocol`](../.claude/skills/gateway-protocol/SKILL.md) and the
[reference](https://docs.twive.app/eventsub-gateway/reference/payloads-and-opcodes) on docs.twive.app.
