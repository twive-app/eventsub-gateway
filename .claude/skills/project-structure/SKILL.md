---
name: project-structure
description: Folder structure and file naming of the EventSub Gateway – the naming rule (folder prefix + subject + role suffix), the suffix tables for beans and plain files, the src/ and test/ trees with one line per file, the dependency rules between core, twitch, gateway and health, and where new code goes. Use before creating, renaming, moving, merging or splitting a file.
---

# Project structure

Path and name of a file say what it does. How the code inside is written is in `code-conventions`, tests in
`testing`. This skill is where the naming and structure rules live – `.github/CODEBASE.md` shows the folders and links
here; when a folder is added or removed, update its folder tree too. `test/docs/ProjectStructure.test.ts` checks that
the `src/` tree below lists exactly the files in `src/` – a new, renamed or removed file needs its line there.

## The naming rule

**File name = class name = folder prefix + optional subject + role suffix.**

```
gateway/session/SessionStore.ts              prefix Session, suffix Store
twitch/eventsub/EventSubConduitManager.ts    prefix EventSub, subject Conduit, suffix Manager
core/proxy/ProxyService.ts                   a concern of its own gets its own folder (not core/http/HttpProxyService)
twitch/TwitchClient.ts                       a file directly in a feature folder carries the feature name
```

- Folders are **singular and lower case** (`session`, `connection`, `app`, `proxy`); the prefix is the folder name in
  PascalCase (`eventsub` → `EventSub`, `http` → `Http`).
- Only two exceptions to the prefix: `core/logging/Logger.ts` and `core/config/EnvMapping.ts`. Don't add new ones.
- Name a thing after what it is, not where it was first used: a helper that builds error responses is
  `HttpErrorResponse.format()`, not `HttpResponses.jsonError()`.
- No camelCase files except `src/index.ts` and `src/Main.ts`. Functions and constants belong in a class or an object
  named like the file (`RedisKeys`, `GatewayProtocol`). Types and zod schemas are exported next to the class they
  belong to; a schema or table that outgrows its class gets its own file in the same folder (`ConfigSchema.ts`,
  `EnvMapping.ts` next to `ConfigManager.ts`).
- `@Autowired()` fields are the camelCase class name – renaming a class renames every such field **and every
  `provideBean("…")` in the tests**, and moves its test file.
- Aim for at most ~400 lines per file (data tables like `EventSubScopeRules.ts` may be longer). When a file grows
  clearly beyond, split it by role; merge files that only make sense together.

### Beans

| Suffix           | Role                                                            | Examples                                        |
|------------------|-----------------------------------------------------------------|-------------------------------------------------|
| `…Controller`    | HTTP endpoints (`@Route`): read the request, delegate, respond  | `HealthController`, `EventSubWebhookController` |
| `…Server`        | owns a listening socket (`Bun.serve`)                           | `HttpServer`, `GatewayServer`                   |
| `…Client`        | wrapper around an external system, no business logic            | `HttpClient`, `RedisClient`, `TwitchClient`     |
| `…Store`         | the only owner of its Redis keys                                | `SessionStore`, `AppStore`                      |
| `…Manager`       | lifecycle of a resource: create, reuse, sync, restore           | `ConfigManager`, `EventSubConduitManager`       |
| `…Service`       | logic or orchestration without a resource of its own            | `AppSetupService`, `ProxyService`               |
| `…Handler`       | handles the messages of a protocol, one method per message type | `GatewayHandler`, `EventSubMessageHandler`      |
| `…Authenticator` | verifies credentials, issues and renews tokens                  | `AppAuthenticator`                              |
| `…Registry`      | keeps things of this process in memory                          | `ConnectionRegistry`, `MetricsRegistry`         |
| `…Limiter`       | counts attempts and blocks beyond a limit                       | `AppAuthFailureLimiter`                         |
| `…Dispatcher`    | fans something out to many receivers                            | `SessionDispatcher`                             |
| `…Reporter`      | describes something for another bean, does nothing itself       | `ErrorReporter`                                 |

### Plain files (no `@Bean`, imported directly)

| Suffix         | Holds                                       | Examples                                  |
|----------------|---------------------------------------------|-------------------------------------------|
| `…Protocol`    | wire format: opcodes, close codes, payloads | `GatewayProtocol`                         |
| `…Keys`        | key builders                                | `RedisKeys`                               |
| `…Rules`       | data that decides something                 | `EventSubScopeRules`                      |
| `…Schema`      | the zod schema of a shape                   | `ConfigSchema`                            |
| `…Mapping`     | a table that maps one thing to another      | `EnvMapping`                              |
| `…Scripts`     | the Lua scripts of a store                  | `SessionStoreScripts`                     |
| `…Helper`      | pure functions on a shape                   | `EventSubSubscriptionHelper`              |
| `…Response`    | a shared HTTP response                      | `HttpErrorResponse`                       |
| `…Decorators`  | decorator functions                         | `BeanDecorators`, `GatewayBeanDecorators` |
| `…Transaction` | a builder for the commands of one call      | `RedisClientTransaction`                  |

## Tree

```
src/
├── index.ts                                 CLI (healthcheck, --version) without beans; otherwise imports Main.ts
├── Main.ts                                  every bean file in startup order, Main with @MainClass
├── core/                                    framework and infrastructure – knows no feature
│   ├── bean/BeanManager.ts                  the container: registry, lifecycle, routes, crons, shutdown hooks,
│   │                                        health checks, handler tables, events
│   ├── bean/BeanDecorators.ts               @Bean @Autowired @PostConstruct @MainClass @Route @Cron @ShutdownHook
│   │                                        @HealthCheck @OnRedisReady @InstanceMessage
│   ├── config/ConfigManager.ts              reads and validates the environment once (+ ConfigValues)
│   ├── config/ConfigSchema.ts               zod schema with every default
│   ├── config/EnvMapping.ts                 envMappings (variable → option, parser, file, required), envParsers
│   ├── error/ErrorReporter.ts               error report for the Logger: code, details, location, redaction
│   │                                        (+ MainError)
│   ├── http/HttpClient.ts                   fetch wrapper: JSON, timeout, query building (+ HttpError)
│   ├── http/HttpErrorResponse.ts            the JSON error body of every route
│   ├── http/HttpServer.ts                   Bun.serve for every @Route (SERVER_PORT): 404, 413, 500
│   ├── instance/InstanceManager.ts          the id of this process, its sign of life (renewed every 5 s, removed
│   │                                        on shutdown), which instances are alive, its inbox: send() and the
│   │                                        routing to the @InstanceMessage methods
│   ├── instance/InstanceStore.ts            instances, instance:<id>, the Pub/Sub channel …:inbox, meta:protocol
│   ├── lock/LockService.ts                  locks across instances: tryRun (skip when taken), run (wait), extension
│   ├── lock/LockStore.ts                    lock:* – SET NX PX with a token, extend and free only by it
│   ├── logging/Logger.ts                    pretty or JSON lines, modules, throttling, escaping
│   ├── metrics/MetricsRegistry.ts           counters in memory, Prometheus text format
│   ├── process/ProcessManager.ts            signal and error handlers, one graceful shutdown, exit code
│   ├── proxy/ProxyService.ts                client address behind TRUSTED_PROXIES, limit keys (+ RemoteAddress)
│   ├── redis/RedisClient.ts                 the Redis connection: JSON + zod, transaction/pipeline/scripts, TLS
│   ├── redis/RedisClientTransaction.ts      collects the commands of transaction()/pipeline()
│   ├── redis/RedisKeys.ts                   every key builder, REDIS_KEY_PREFIX
│   └── redis/RedisPubSubClient.ts           the second connection, for Pub/Sub: subscribe, reconnect, resubscribe
├── twitch/                                  everything that talks to Twitch
│   ├── TwitchClient.ts                      every Helix/OAuth call with its priority; waits on 429 (interactive a
│   │                                        few times, background until it goes through)
│   ├── TwitchRateLimiter.ts                 Twitch's request bucket per app before every Helix call: priorities,
│   │                                        reserve, share, waits, own bucket without Redis, ends waits on shutdown
│   ├── TwitchRateLimitStore.ts              app:<id>:rate-limit – the bucket in Lua on the clock of Redis
│   ├── TwitchRateLimitHelper.ts             bucket math (refill, take, sync), priorities, isRateLimited, isAborted
│   ├── app/AppStore.ts                      apps, app:<id> – records, tokens, users, public subscriptions (+ App)
│   ├── app/AppAuthenticator.ts              client id + secret → app access token (cached, hashed secret)
│   ├── app/AppAuthFailureLimiter.ts         blocks an address after too many wrong credentials (on every instance)
│   ├── app/AppAuthFailureStore.ts           address:<key>:auth-failures
│   ├── app/AppSetupService.ts               app setup on IDENTIFY and for repairs, one at a time per app
│   ├── app/AppBotUserService.ts             botUserId of IDENTIFY: verify, store, warn when it flaps
│   ├── app/AppConduitCheckService.ts        every 5 min: disabled shard, deleted conduit, revoked authorization subs
│   ├── app/AppTokenRenewalService.ts        RECONNECT (4012) a day before an app token expires
│   ├── app/AppCleanupService.ts             inactive apps: conduit deleted, later the whole app
│   └── eventsub/
│       ├── EventSubWebhookController.ts     POST /twitch/webhook/callback: signature, age, de-duplication, challenge
│       ├── EventSubWebhookStore.ts          eventsub:message:<id>
│       ├── EventSubMessageHandler.ts        notifications → sessions; grants, revokes, revocations → managers
│       ├── EventSubConduitManager.ts        one conduit per app: create, reuse, shard → webhook, orphans
│       ├── EventSubSubscriptionManager.ts   create, delete and list subscriptions, SUBSCRIPTION_FAILED
│       ├── EventSubUserSubscriptionManager.ts   authorized users: grant, revoke, resync, restore (one user at a
│       │                                    time), USER_SUBSCRIBED
│       ├── EventSubReconcileService.ts      after a bot or subscriptionTypes change: remove what no longer fits
│       ├── EventSubPublicSubscriptionManager.ts the logic of /twitch/subscriptions: list, public subscriptions
│       ├── EventSubSubscriptionController.ts    GET/POST/DELETE /twitch/subscriptions (client id + secret)
│       ├── EventSubScopeService.ts          scopes → subscriptions, public rule checks, bot user of a subscription
│       ├── EventSubScopeRules.ts            alwaysSubscribed, scopeRules, publicSubscriptionRules
│       ├── EventSubSubscriptionHelper.ts    subscriptionKey, condition user, conduit transport, isWantedType
│       ├── EventSubLimitService.ts          Twitch's subscription limit (max_total_cost) per app: logs, /health
│       └── EventSubLimitStore.ts            app:<id>:usage
├── gateway/                                 the WebSocket gateway
│   ├── GatewayProtocol.ts                   public API: opcodes, close codes, events, payloads, schemas
│   ├── GatewayBeanDecorators.ts             @OpCode and the routing of client payloads
│   ├── GatewayServer.ts                     Bun.serve WebSocket: upgrade, limits, parsing, rate limit, shutdown
│   ├── GatewayHandler.ts                    HEARTBEAT, IDENTIFY, RESUME
│   ├── connection/ConnectionRegistry.ts     sockets of this process: send, close, backlog, rate limit, timeouts
│   ├── connection/ConnectionAuthService.ts  what IDENTIFY and RESUME share: claim, auth failures, errors, metric
│   ├── connection/ConnectionLimitManager.ts connections per instance and per address (on every instance), the
│   │                                        connections of gone instances
│   ├── connection/ConnectionLimitStore.ts   address:<key>:connections, instance:<id>:connections
│   ├── connection/ConnectionStore.ts        pending-connection:<id>, app:<id>:connection:<id>, heartbeat
│   ├── session/SessionStore.ts              sessions, sequence, replay buffer, index; detach on startup
│   ├── session/SessionStoreScripts.ts       Lua: dispatch, detach, destroyOwned
│   └── session/SessionDispatcher.ts         an event to every session – exactly once, in order per socket
└── health/
    ├── HealthCheckService.ts                runs every @HealthCheck + the gateway stats
    ├── HealthController.ts                  GET /health (200/503)
    ├── HealthMetricsController.ts           GET /metrics (Bearer METRICS_TOKEN, 404 without)
    └── HealthPushService.ts                 calls HEALTH_PUSH_URL while healthy

test/
├── helpers.ts                               loadConfig(), provideBean(), testWebhookSecret, testCallbackUrl
├── mockups/                                 TwitchMockup, GatewayMockup, RedisClientMockup, LockStoreMockup,
│                                            AppAuthFailureStoreMockup, TwitchRateLimitStoreMockup,
│                                            ConfigManagerMockup, LoggerMockup, WebSocketMockup
├── unit/                                    one class at a time, same tree as src/
├── flows/                                   the gateway as a whole against TwitchMockup (<Topic>.test.ts)
├── integration/                             the Redis code against TEST_REDIS_URL, same tree as src/ (TestRedis.ts)
└── docs/                                    the docs against the code (GATEWAY.md tables, this src/ tree)
```

A moved or renamed class moves its test too: `test/unit/<same path>/<Class>.test.ts` with `describe("<Class>", …)`.

## Dependency rules

- `core` imports nothing from `twitch`, `gateway` or `health`.
- Between the feature folders only `import type` + `@Autowired` – the module graph stays free of cycles.
  `gateway/GatewayProtocol.ts` is the exception: a leaf (zod + `twitch-dev-types`) that may be imported anywhere,
  also as a value.
- Value imports inside a feature are fine as long as they create no cycle (`ConnectionStore` uses
  `SessionStore.attachedTtlMs()`).
- Redis only in `…Store` beans, Twitch HTTP only in `TwitchClient`, `process.env` only in `ConfigManager`.
- Events reach clients only through `sessionDispatcher.dispatch(clientId, eventName, data, routingUserId)`.

## Where does new code go?

| I want …                      | Here                                                                                                                                                                                        |
|-------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| an HTTP endpoint              | a `@Route` in a `<Prefix>…Controller` of the feature, imported in `Main.ts` before `HttpServer`                                                                                             |
| a client opcode               | `GatewayProtocol.ts` + an `@OpCode` method in `GatewayHandler` – see `gateway-protocol`                                                                                                     |
| a dispatch event              | `GatewayDispatchEvent` in `GatewayProtocol.ts` – see `gateway-protocol`                                                                                                                     |
| a Twitch API call             | a method in `TwitchClient` with the types of `twitch-dev-types`; its callers pass the priority (`twitch-eventsub` → Twitch's rate limit)                                                    |
| an EventSub type or scope     | `EventSubScopeRules.ts` – see `twitch-eventsub`                                                                                                                                             |
| a Redis key                   | `RedisKeys`, the owning `…Store`, the key list in `code-conventions`                                                                                                                        |
| a recurring job               | a `@Cron(…)` method on the bean that owns the job – once per cluster inside `lockService.tryRun(…)` (`code-conventions` → Redis)                                                            |
| a message to another instance | an `@InstanceMessage(type, schema)` method on the receiving bean, `instanceManager.send(…)` on the sending one (`code-conventions` → Redis)                                                 |
| startup work that needs Redis | an `@OnRedisReady()` method – not `@PostConstruct`, Redis may not be up yet                                                                                                                 |
| a health check                | a `@HealthCheck(name)` method on the bean it checks – it appears in `GET /health` under `checks.<name>`                                                                                     |
| a metric                      | a counter `metricsRegistry.increment(name, help, labels)` where it happens (label values from a fixed set, never client input); a gauge in `HealthMetricsController` (read on every scrape) |
| a helper without state        | a plain file with a suffix from the table (static class or `as const` object)                                                                                                               |
| a configuration option        | the checklist in `code-conventions` → Configuration (also in `CONTRIBUTING.md`)                                                                                                             |
| a new feature                 | a singular folder in `src/` (e.g. `src/clip/` with `ClipStore.ts`), its alias in `tsconfig.json`, its beans in `Main.ts`, the folder in the tree here and in `CODEBASE.md`                  |
