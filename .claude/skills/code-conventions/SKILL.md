---
name: code-conventions
description: How TypeScript is written in the EventSub Gateway – Bun runtime and tsconfig, the bean container and its decorators, explicit types (ESLint), formatting and line wrapping, exports and visibility, logging with modules and field names, errors, HTTP routes and Twitch calls, configuration options (with the checklist for a new one), Redis rules and keys. Use before writing or reviewing any code in src/ or test/.
---

# Code conventions

Where a file goes is in `project-structure`, how tests are built in `testing`. This skill is where the rules live –
`.github/CODEBASE.md` only summarizes them and links here. When a rule changes, change it here; when a section is
added, renamed or removed, update the overview in `CODEBASE.md` too.

## Bun and TypeScript

- **Bun** (exact version in `engines.bun` of `package.json` and `ARG BUN_VERSION` of the `Dockerfile`) is runtime,
  package manager and bundler. Prefer its built-ins: `Bun.serve` (HTTP and WebSocket), `RedisClient` from `"bun"`
  (imported as `BunRedisClient`), `fetch`, `crypto.randomUUID()`, `node:crypto`, `Bun.sleep`.
- `tsconfig.json`: Bun's recommendation (`module: Preserve`, `moduleResolution: bundler`, `noEmit`,
  `verbatimModuleSyntax`, `allowImportingTsExtensions`) plus `experimentalDecorators: true` and
  `useDefineForClassFields: false` – the bean container needs both. `strict`, `noUnusedLocals`,
  `useUnknownInCatchVariables`.
- One path alias per top-level folder: `@core/*`, `@twitch/*`, `@gateway/*`, `@health/*` (a new folder needs its line
  in `tsconfig.json`). Every import of `src/` uses the alias with the `.ts` extension, also inside the same folder:
  `import type {SessionStore} from "@gateway/session/SessionStore.ts";`. Only the side-effect imports in `Main.ts`
  leave the extension out. Tests import `src/` through the aliases and other `test/` files relatively.

## Beans

`core/bean/BeanManager.ts` is the container (registry, lifecycle, routes, crons, shutdown hooks, health checks,
handler tables, events); the decorators in `core/bean/BeanDecorators.ts` only hand metadata to it.

| Decorator                   | Effect                                                                                                                                                                                                                    |
|-----------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `@Bean()`                   | creates the class once when its module loads, registered under the class name                                                                                                                                             |
| `@Autowired()`              | lazy getter for another bean – the **property name** is the camelCase class name                                                                                                                                          |
| `@PostConstruct()`          | runs after every module loaded, awaited one after another **in import order**                                                                                                                                             |
| `@MainClass()`              | only on `Main`: installs the process handlers, runs the `@PostConstruct`s, starts the crons                                                                                                                               |
| `@Route(method, path)`      | HTTP route of `HttpServer`: `(request: BunRequest, context: RouteContext) => Promise<Response>`                                                                                                                           |
| `@Cron(cronTime)`           | croner job (seconds allowed: `*/5 * * * * *`), skipped while the last run still runs, errors logged                                                                                                                       |
| `@HealthCheck(name)`        | part of `GET /health`, the health push and `/metrics`: returns `{ok, failure?, details?}`                                                                                                                                 |
| `@OnRedisReady()`           | runs once when Redis is reachable for the first time – startup work that needs Redis                                                                                                                                      |
| `@InstanceMessage(type, …)` | handles a message another instance sent (`InstanceManager.send`, Pub/Sub, at most once); `data` is validated with the zod schema of the decorator first                                                                   |
| `@ShutdownHook(order = 50)` | runs on SIGINT/SIGTERM, a failed startup or an uncaught exception, lowest order first                                                                                                                                     |
| `@OpCode(op, schema)`       | `gateway/GatewayBeanDecorators.ts`: handles a client opcode; `GatewayServer` validates `d` with the schema (else 4002), unknown opcodes get 4001 – the handler table `opcode` lives in `gateway`, `core` knows no opcodes |

- `src/index.ts` runs the CLI without loading a bean; only to start the gateway it imports `src/Main.ts`, which
  imports **every bean file in startup order** (core → twitch → gateway → health, `HttpServer` last). A new bean file
  goes into that list – `test/unit/core/bean/BeanManager.test.ts` checks that `HttpServer` stays last.
- A value import of a bean file elsewhere loads it earlier and moves its `@PostConstruct` forward. Helpers that other
  files import as values therefore live in files without a bean (`HttpErrorResponse`).
- **Constructors are free of side effects and never use other beans** – put that work into `@PostConstruct()`.
- A failing `@PostConstruct` stops the startup through `ProcessManager.shutdown()`, so the shutdown hooks close what
  already started. A `@PostConstruct` must never wait forever.
- Shutdown order today: health push 1, gateway 10, HTTP 20, webhook processing 30, sign of life of the instance 90,
  Pub/Sub connection 95, Redis 100.
- Recurring work is always a `@Cron` – never `setInterval`.

## Explicit types (checked by ESLint)

Everything that can carry a type annotation has one, even where TypeScript could infer it:

| What                                                                  | Rule                                               |
|-----------------------------------------------------------------------|----------------------------------------------------|
| variables (`const`, `let`)                                            | `no-restricted-syntax` in `eslint.config.ts`       |
| destructuring, class properties, parameters (also of arrow callbacks) | `@typescript-eslint/typedef`                       |
| return types of functions, methods and arrow functions (also `void`)  | `@typescript-eslint/explicit-function-return-type` |
| `public`/`private`/`protected` on every member, constructors too      | `@typescript-eslint/explicit-member-accessibility` |

```ts
const port: number = 3000;                        // not: const port = 3000;
const {clientId, secret}: Credentials = data;     // not: const {clientId, secret} = data;
private isShuttingDown: boolean = false;          // not: private isShuttingDown = false;
ids.map((id: string): string => id.trim());       // not: ids.map((id) => id.trim());
for (let i: number = 0; i < 3; i++) { … }
```

The only exceptions (the ESLint options allow exactly these – never `eslint-disable`): loop variables of
`for…of`/`for…in`, `catch (error)` (already `unknown`), zod schemas named `…Schema` whose value is a call (the type sits
next to it: `type AppToken = z.infer<typeof appTokenSchema>`), and objects with `as const` or `satisfies`. If a type is
awkward inline, add a named type or use an indexed access type (`ConfigValues["gateway"]["rateLimit"]`).

- No `any` (use `unknown` + narrowing or zod), no non-null assertion except on `@Autowired`/definite fields.
- `interface` for object shapes, `type` for unions and mapped types, `import type` for type-only imports.
- Enum members PascalCase; variables and module constants camelCase (`const maxMessageAgeMs: number = …`).

## Formatting

ESLint checks double quotes, 4 spaces, `{a}` without inner spaces, at most one empty line and trailing commas on
multiline lists – `always-multiline` also wants one **after the last argument of a wrapped call** and the last
parameter of a wrapped signature. `bun run lint:fix` fixes those.

ESLint also checks the layout, but `lint:fix` can't fix it – wrap by hand:

- **At most 120 characters per line** (`max-len`). A line with a string, a template literal, a regex or a URL may be
  longer – never split a message to fit.
- Wrapped arrays, objects and argument lists are wrapped **consistently** (all entries on one line or each on its
  own), `&&`, `||`, `?` and `:` start the next line, the dot of a chained call starts the line.

Which layout to pick when a line is too long is not checked – keep to the rules below.

- **Object literals: one property per line with a trailing comma** – log fields, return values, arguments, options,
  array entries – even with a single property. Only objects of shorthand properties may stay on one line if they fit
  (`{port}`, `{accessToken, clientId}`), and short constants that read as a table (the condition templates at the top
  of `EventSubScopeRules.ts`).

  ```ts
  this.logger.warn("AUTH", "IDENTIFY rejected: unknown botUserId (4004)", {
      app: data.clientId,
      botUser: data.botUserId,
      ip: connection.socket.data.remoteAddress,
  });
  if (!pending) return {
      status: "expired",
  };
  ```

- **Too long for one line:** arrays one entry per line; method chains one call per line with the dot in front; the
  body of an arrow function on the next line with the closing `)` on its own line; conditions broken before `&&` /
  `||` with the closing `)` on its own line; named imports one per line.

  ```ts
  const existing: EventSubSubscription[] = subs.filter((sub: EventSubSubscription): boolean =>
      EventSubSubscriptionHelper.isOnConduit(sub, app.conduitId),
  );
  if (!EventSubSubscriptionHelper.isOnConduit(sub, app.conduitId)
      || publicKeys.has(EventSubSubscriptionHelper.subscriptionKey(sub))
  ) continue;
  ```

- An `if` with a single statement has no braces.
- `switch`: no braces around a `case` – also when it declares a variable (every name only once per `switch`); the
  body starts on the line after `case`, and an empty line separates the cases (cases that share a body stay together).
- A long signature: one parameter per line, `)` and the return type on their own line. A long call: one argument per
  line – or, when a type or an expression is the reason, a named type (`type SetupRun = Promise<…>`) or a variable
  (`const key: string = RedisKeys.twitch.app(clientId);`) first.
- A one-line arrow callback with a statement body becomes an expression: `(): void => job.stop()`.
- A value used once goes straight where it's used instead of into a variable, unless the name explains something.
- Imports: Node built-ins (`node:crypto`), packages (`bun`, `zod`, `twitch-dev-types`), then the aliases.
- A shape used more than once gets a named `interface`, members one per line.

## Exports, visibility and comments

- `export` only what another file imports; delete what nothing uses. Bean classes only loaded by `Main.ts` keep their
  `export`.
- `public` only for members used outside the class – including the methods the container calls (`@Route`, `@Cron`,
  `@PostConstruct`, `@ShutdownHook`, `@OnRedisReady`, `@HealthCheck`, `@OpCode`). Everything else `private`; tsc
  reports unused private members.
- Static-only classes are fine for helpers without state (`HttpErrorResponse`, `EventSubSubscriptionHelper`).
- JSDoc (`/** … */`) on every class and every method that isn't self-explanatory – one sentence. Inline `//` comments
  explain *why*, not *what*.

## Logging

`this.logger.<debug|info|success|warn|error>(MODULE, message, fields?, error?)`, and `warnThrottled(…)` (once per
30 s per message, with a `suppressed` count) for anything that can repeat per request or event.

```
2026-11-16 19:20:01 [SUCCESS] [SESSION]    | Identified  id=2b6c3e64-… app=gp762n… conn=9a1f0c2e-…
2026-11-16 19:20:02 [WARN]    [EVENTSUB]   | Subscribe failed  app=gp762n… type=channel.chat.message user_id=999
{
  "error": {"code": "HTTP_ERROR", "message": "POST api.twitch.tv/helix/eventsub/subscriptions failed with status 403",
            "details": {"request": {"method", "url", "headers", "body"}, "response": {"status", "headers", "body"}}},
  "context": {"app": "gp762n…", "type": "channel.chat.message", "condition": {…}},
  "location": {"file": "EventSubSubscriptionManager.ts", "line": 69, "method": "createSubscriptions"}
}
```

With `LOG_FORMAT=json` every line is one JSON object (`time`, `level`, `module`, `message`, `fields`, `error`, …) –
the rules below apply to both formats.

| Module    | For                                      | Module       | For                                   |
|-----------|------------------------------------------|--------------|---------------------------------------|
| `SYSTEM`  | startup, shutdown, process               | `CONDUIT`    | conduits and shards                   |
| `REDIS`   | the Redis connection                     | `EVENTSUB`   | subscriptions, limits, authorizations |
| `HTTP`    | HTTP server and routes                   | `WEBHOOK`    | incoming Twitch messages              |
| `HEALTH`  | health push                              | `GATEWAY`    | the WebSocket server                  |
| `AUTH`    | credentials, app tokens, blocked clients | `CONNECTION` | sockets, heartbeats, timeouts         |
| `APP`     | app setup, bot user, cleanup             | `SESSION`    | IDENTIFY, RESUME, close               |
| `CLUSTER` | instance id, sign of life, locks         | `DISPATCH`   | sending events to sessions            |

- **Message:** short, without ids or values (`"Subscribe failed"`, not `"Failed to subscribe to x for app y"`); a
  close code belongs in it (`"Heartbeat missed, closing (4008)"`). Never JSON in the message – an object such as a
  condition is spread into its own `key=value` fields.
- **Fields:** the id of what the module is about comes **first** and is called `id` (client id under `APP`, conduit id
  under `CONDUIT`, subscription id under `EVENTSUB`, session id under `SESSION`, connection id under `CONNECTION`;
  under `WEBHOOK` it's `message`, the Twitch message id). Then `app` (client id), then the rest: `user`, `botUser`,
  `session`, `conn`, `conduit`, `type`, `ip`, `count`, `reason`, `status`.
- **Levels:** `debug` per request, event or subscription (only with `LOG_DEBUG`; guard expensive ones with
  `isDebugEnabled()`), `info` state changes, `success` a completed action, `warn` what the gateway handles itself,
  `error` what stays broken. Many similar actions → one `info` with `count`.
- **Errors** go along as the last argument: `this.logger.error("CONDUIT", "Could not create a conduit", {…}, error)`
  prints the JSON block above – code, message, details (a failed request with headers, body and the response), the
  fields as `context`, the `location`; bugs (TypeError & co.) and `LOG_DEBUG` add the `stack`. `ErrorReporter` (only
  the `Logger` uses it) builds it and redacts every secret. Own errors: `throw new MainError("MACHINE_CODE", "…")`.
- **Latency:** on the hot path (webhook → socket) forward first – bookkeeping (Helix calls, logging) runs after the
  dispatch.
- **Never log or store secrets or tokens in plain text.** The `Logger` escapes control characters of client input –
  still never log whole client payloads.

## HTTP and Twitch calls

- `HttpServer` (`SERVER_PORT`) serves every `@Route`; routes live in `…Controller` beans. A thrown error becomes 500,
  a too large body 413, an unknown route 404 – all with `HttpErrorResponse.format(status, error, message?, headers?)`,
  which controllers use for their own errors too.
- The client address comes from the route `context` / `ProxyService.resolve()` (`X-Forwarded-For` only from
  `TRUSTED_PROXIES`), never from the header directly; per-address limits use `ProxyService.toLimitKey()`.
- Signatures need the raw body: `await request.text()`, then verify, then `JSON.parse`.
- Every Twitch call is a method of `TwitchClient` on top of `core/http/HttpClient.ts` (fetch, timeout, JSON, query
  building) and names who waits for it – `priority: "interactive" | "background"` in its `AppAuth` (`twitch-eventsub`
  → Twitch's rate limit). A non-2xx response throws `HttpError` (`HttpError.statusOf(error)`,
  `HttpError.messageOf(error)`); the calling bean logs its own message and returns `null`/`false`.

## Configuration

- `core/config/ConfigSchema.ts` – the zod schema with every default (sections with `.prefault({})`).
- `core/config/EnvMapping.ts` – `envMappings`: variable → option path, parser (`text`, `integer`, `decimal`, `flag` =
  `z.stringbool()`, never `z.coerce.boolean()`, `list` = comma separated), `file: true` for secrets that may come from
  `<NAME>_FILE`, `required: true` only without a sensible default.
- `ConfigManager` reads `process.env` once, treats empty values as unset and reports every problem in one error that
  stops the startup (secrets never echoed). Read options with `this.configManager.get().section.key`.

**A new option needs all of:**

1. a field in `ConfigSchema.ts` with a sensible `.default()`
2. an entry in `EnvMapping.ts` (`SECTION_KEY` in upper snake case, the right parser, `file: true` for secrets)
3. the variable with a comment and its default in the right block of `.env.example` –
   `test/unit/core/config/ConfigManager.test.ts` fails when `.env.example` and `envMappings` differ
4. a row in the matching section of docs.twive.app → `configuration/variables` (and the self-hosting or operations
   page where operators need to know it) – in the repository `twive-app/docs`
5. a variable in `pelican/egg-eventsub-gateway.yaml`
6. in `compose.yml` only as a commented example in the `x-common` block, if operators commonly set it

## Redis

Redis is the only datastore, shared by every gateway instance on the same database (same `REDIS_*` and
`REDIS_KEY_PREFIX`). In memory only what can't be serialised or concerns an open socket (`ConnectionRegistry`) plus
per-process caches and counters – a map that decides something for the whole gateway (a limit, "already done") belongs
in Redis, a map in memory may only save a Redis call or dedupe a log.

```
meta:protocol                                   STRING  cluster protocol of the data            InstanceStore
instances                                       SET     instances that announced themselves     InstanceStore
instance:<instanceId>                           JSON    sign of life of an instance (TTL 15 s)  InstanceStore
instance:<instanceId>:inbox                     CHANNEL Pub/Sub inbox of an instance            InstanceStore
instance:<instanceId>:connections               HASH    its share of the address counters       ConnectionLimitStore
lock:<name…>                                    STRING  token of the lock holder (TTL)          LockStore
apps                                            SET     all client ids                          AppStore
app:<clientId>                                  JSON    app (conduit, bot, types, flags)        AppStore
app:<clientId>:token                            JSON    app access token (TTL)                  AppStore
app:<clientId>:users                            SET     authorized user ids                     AppStore
app:<clientId>:revocation:<userId>              STRING  when the user revoked (TTL 1 h)         AppStore
app:<clientId>:subscriptions                    HASH    requested public subscriptions          AppStore
app:<clientId>:usage                            JSON    subscription usage (TTL 2 h)            EventSubLimitStore
app:<clientId>:rate-limit                       HASH    Twitch's request bucket (TTL 10 min)    TwitchRateLimitStore
app:<clientId>:sessions                         SET     session ids of the app                  SessionStore
app:<clientId>:session:<sessionId>              JSON    session                                 SessionStore
app:<clientId>:session:<sessionId>:seq          STRING  sequence number                         SessionStore
app:<clientId>:session:<sessionId>:buffer       LIST    replay buffer                           SessionStore
app:<clientId>:connection:<connectionId>        JSON    identified connection                   ConnectionStore
pending-connection:<connectionId>               JSON    before IDENTIFY/RESUME (TTL)            ConnectionStore
address:<addressKey>:connections                STRING  connections of an address               ConnectionLimitStore
address:<addressKey>:auth-failures              STRING  failed authentications (TTL)            AppAuthFailureStore
eventsub:message:<messageId>                    STRING  webhook de-duplication (TTL 10 min)     EventSubWebhookStore
```

- **The schema is ordered by what the data is, not by the code that writes it** – so a developer browsing Redis (e.g.
  RedisInsight, which shows every `:` part as a folder) finds everything of an app under `app:<clientId>`:
  - a record is `<entity>:<id>` (singular), what belongs to it `<entity>:<id>:<part>`, a SET that lists records the
    plural (`apps`, `instances`, `app:<id>:sessions`); parts are lowercase words, several joined with `-`;
  - an id never contains `:` – `RedisKeys` turns the `:` of IPv6 limit keys into `-`;
  - Redis is never scanned (`KEYS`/`SCAN` block or walk the whole database): every lookup is by full key, every
    listing reads its index SET. Key length doesn't matter for speed – Redis finds every key by its hash – so names
    stay readable words, not abbreviations.
- Only `…Store` beans use `RedisClient`, each for its own keys (last column). Keys only from `RedisKeys` (also in Lua:
  pass them as `KEYS`), never string templates; `RedisKeys` adds `REDIS_KEY_PREFIX`. Sessions reference their app only
  by `clientId`. A new key goes into `RedisKeys`, its store, `test/unit/core/redis/RedisKeys.test.ts`, this list and
  the table on docs.twive.app → `configuration/redis` → Keys.
- A store never touches another store's keys. An atomic operation across two stores uses the other store's `add…()`
  helper inside one transaction (`ConnectionStore.addPromotion` in `SessionStore`).
- **Never `MULTI`/`EXEC`** – Bun shares one connection between all callers. `transaction(build)` runs the commands
  of a `RedisClientTransaction` in one Lua script, `pipeline(build)` batches without atomicity, `evalScript()` runs
  own scripts (`SessionStoreScripts`), `updateJson()` is compare-and-set, `createIfNotExists()` is SET NX + index.
- Commands fail fast while Redis is down. Never drop state silently: abort and let the caller answer (IDENTIFY or
  RESUME → INVALID_SESSION). Only caches may degrade (webhook de-duplication → process anyway).
- Lua may decode JSON with `cjson` but must not re-encode values that contain arrays (an empty array becomes `{}`).
- **Work that may run only once at a time in the whole cluster takes a lock – never an in-memory lock alone.** Every
  instance on the same database counts (each process has its own `InstanceManager.instanceId`). `LockService`:
  `tryRun(name, task, holdMs)` skips when another instance holds the lock – for `@Cron` jobs that run once per
  cluster, with `holdMs` so an instance whose clock is a little behind doesn't run the job again; `run(name, task)`
  waits until it is free – for work that must run one after another (setup of an app, one user's subscriptions). A
  map of running promises may stay in front of the lock, so callers in the same process share one run
  (`AppSetupService.setupLocks`). Lock names are lists (`["apps", clientId, "setup"]`), `RedisKeys.cluster.lock()`
  makes the key. Locks are taken in one order – app (setup, reconcile) before user – and never the other way round.
  A `@Cron` that only concerns this process (its sockets, its caches) takes no lock; say so in a comment.
- **Between instances only through their inboxes:** `instanceManager.send(instanceId, type, data)` and an
  `@InstanceMessage(type, schema)` method on the receiving side. A message arrives at most once (Pub/Sub keeps
  nothing) – it only saves the other instance from waiting; the state stays in Redis and the receiver can always read
  it again (e.g. the replay buffer on the next heartbeat). `RedisPubSubClient` is the only subscribed connection,
  channels come from `RedisKeys` like keys (Pub/Sub ignores the database number – the instance id keeps two
  deployments on one Redis apart).
- **Raise `clusterProtocol` (`InstanceManager`) when the previous version can't read what this one writes** – a key,
  a JSON record (a new required field, a renamed one), a Lua script's data, an `@InstanceMessage` type or schema. An
  instance refuses to start next to one with another protocol, so such an update stops every instance first; it is a
  major release and its notes say so. Additions an older instance ignores (an optional field, a new key) keep it.
  The data keeps the protocol it was written with (`meta:protocol`, written by the first instance on an empty
  database) and an instance doesn't start on data of another protocol either – a release that raises it brings a
  migration of the data (or says that the data starts over).
