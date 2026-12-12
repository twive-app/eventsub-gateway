---
name: testing
description: How the EventSub Gateway is tested with bun:test – which kind of test fits (unit, flow, integration), stand-in beans with provideBean, loadConfig, the mockups (TwitchMockup, GatewayMockup, RedisClientMockup, LoggerMockup, WebSocketMockup), TestRedis for integration tests, time and races, coverage in CI. Use when writing, fixing or reviewing tests, or when a change needs a test.
---

# Testing

`bun run test` runs everything in `test/` without Twitch and without network. Tests follow the same code rules as
`src/` – they are typechecked and linted (`code-conventions`). This skill is where the test rules live;
`.github/CODEBASE.md` → Tests only summarizes them and links here.

## Which test?

| Kind        | Folder              | For                                                                                                                                                 |
|-------------|---------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------|
| Unit        | `test/unit/`        | one class with its rules: scope → subscriptions, validation, signatures, limits, redaction, config parsing                                          |
| Flow        | `test/flows/`       | the gateway as a whole against Twitch in memory: setup, grants, revocations, repairs, races                                                         |
| Integration | `test/integration/` | everything whose correctness lives in Redis: the Lua scripts (dispatch, detach, heartbeat, `AppStore.removeInactive`), TTLs, compare-and-set, races |
| Docs        | `test/docs/`        | the docs against the code: the `src/` tree of `project-structure`                                                                                   |

- `test/unit/` and `test/integration/` mirror `src/` (`test/unit/core/proxy/ProxyService.test.ts`, one file per
  class, `describe("<Class>", …)`); flows are named by topic (`test/flows/<Topic>.test.ts`).
- A bug fix comes with a test that fails without the fix. New behaviour comes with tests of its rules.
- Test names describe the behaviour: `test("a failing app doesn't stop the others", …)`.

## Unit tests: stand-in beans

`@Autowired` resolves a bean on first access by its token – the camelCase class name. Register stand-ins with
`provideBean(token, object)` from `test/helpers.ts` **before** creating the class under test:

```ts
beforeEach((): void => {
    logger = new LoggerMockup();
    provideBean("logger", logger);
    provideBean("appStore", {getClientIds: async (): Promise<string[]> => ["a", "b"]});
    provideBean("connectionRegistry", {
        reconnectApp: (clientId: string): number => {
            reconnected.push(clientId);
            return 1;
        },
    });
});

test("only apps with an expiring token and a session get RECONNECT", async (): Promise<void> => {
    await new AppTokenRenewalService().renewExpiringTokens();

    expect(reconnected).toEqual(["a"]);
    expect(logger.messages("info")).toEqual(["App access token expires soon, clients asked to RESUME"]);
});
```

- A stand-in only needs the members the code under test uses. A wrong token (an old class name) silently leaves the
  real bean or none – check the name.
- Configuration only through `loadConfig({VARIABLE: "value"})` (the required variables are set, a local `.env` is
  ignored) and `new ConfigManagerMockup(config)`; `configManagerMockup.set(…)` changes it later.
- `LoggerMockup` records instead of printing: `logger.messages("warn")` returns the messages of a level.
- `WebSocketMockup` is a socket for `ConnectionRegistry`/`GatewayHandler` tests: `asSocket()`, `summary()` of the sent
  frames, `closed` with code and reason.
- `RedisClientMockup` keeps keys in memory for beans that only need plain get, set, set-member and hash calls –
  `evalScript()` does nothing, so scripts and transactions belong in integration tests.
- Time with `setSystemTime()` from `bun:test` – never real waiting for timeouts.

## Flows: `GatewayMockup` + `TwitchMockup`

`TwitchMockup` is Twitch in memory – token, conduits, shards, subscriptions and authorizations with Twitch's rules
(409 duplicate, 403 without authorization, cost and `max_total_cost`, 429, a Helix bucket per app with the
`Ratelimit-*` headers, deleting a conduit deletes its subscriptions). It replaces `fetch` and sends signed webhooks to the gateway. `GatewayMockup` wires fresh beans
against it: everything that talks to Twitch is real, the stores run on `RedisClientMockup`, dispatches are recorded.

```ts
const gateway: GatewayMockup = new GatewayMockup();          // GatewayMockup({GATEWAY_…: "…"}) for other config
gateway.twitch.registerApp(clientId, secret);
await gateway.identify(clientId, secret, botUserId);          // the Twitch part of IDENTIFY
await gateway.twitch.authorize(clientId, "111", ["bits:read"]);
await gateway.waitFor((): boolean => gateway.twitch.subscriptionSummary(clientId).includes("channel.cheer 111"));
expect(gateway.events(clientId, "USER_SUBSCRIBED")).toHaveLength(1);
gateway.dispose();                                            // afterEach: puts the real fetch back
```

| `TwitchMockup`                                                                                                     | Does                                                                                 |
|--------------------------------------------------------------------------------------------------------------------|--------------------------------------------------------------------------------------|
| `registerApp(clientId, secret)`                                                                                    | a Twitch app whose credentials are valid                                             |
| `authorize(clientId, userId, scopes)` / `revoke(…)`                                                                | a user grants / revokes the app – sends `user.authorization.*`                       |
| `emit(clientId, type, condition, event)`                                                                           | a notification to every matching subscription                                        |
| `revokeSubscriptions(clientId, status, matches)`                                                                   | Twitch revokes subscriptions with a reason (`version_removed`, …)                    |
| `failNext(route, status \| "network", times)`                                                                      | the next calls of a route fail, e.g. `failNext("POST /eventsub/subscriptions", 403)` |
| `interruptAfter(route, action)`                                                                                    | runs `action` between two steps of the gateway – how races are reproduced            |
| `deleteConduitExternally(id)`, `disableShard(id)`, `removeUser(id)`, `setUnreachable(true)`                        | outside changes                                                                      |
| `subscriptionSummary(clientId)`, `subscriptionsOf(…)`, `conduitsOf(…)`, `count(route)`, `requests`, `maxTotalCost` | what Twitch has                                                                      |
| `spend(clientId, points)`, `rateLimitRemaining(clientId)`, `rateLimitPoints`                                       | the developer's own Helix calls, the points left, the bucket size (Ratelimit-Limit)  |

- Background work after a webhook runs on its own – wait with `gateway.waitFor(condition)`, never with a fixed sleep.
- A restart: `new GatewayMockup({}, gateway.twitch)` – same Twitch, fresh process and an empty Redis.
- `gateway.appsWithSessions.add(clientId)` makes an app count as connected (conduit check, cleanup).
- Twitch's request bucket runs for real (`TwitchRateLimiter`) on `TwitchRateLimitStoreMockup` (`gateway.rateLimits`,
  shared by a second instance): `setTokens(clientId, n)` empties it, `down` = Redis lost; `dispose()` ends the waits.
  An injected 429 empties the bucket – give such tests `TWITCH_RATE_LIMIT_RESERVE: "0"`, or background work waits
  ~7.5 s for the reserve. Spy on `gateway.rateLimiter.acquire` to see the priority of every Helix call.
- `AppAuthFailureStoreMockup` keeps failed authentications in memory (`gateway.authFailures`, `down` = Redis lost) –
  give every test that creates an `AppAuthFailureLimiter` a fresh one, or it inherits the counts of another file.
- Locks run for real (`LockService`) on `LockStoreMockup` (`gateway.locks`). A job keeps its lock a while after a run
  (`holdMs`) – before running it again in the same test, `gateway.locks.expireAll()` lets that time pass.
- Two instances at once: `new GatewayMockup({}, first.twitch, first)` – same Twitch, Redis and locks, its own beans;
  the webhooks keep going to the first one (`test/flows/MultiInstance.test.ts`).

## Integration tests: `TestRedis`

They need a real Redis in `TEST_REDIS_URL` and are skipped without it – except in CI, where a missing URL fails the
run. Use a separate Redis; the tests write under their own prefix and never flush a database, but don't point them at
data you need:

```bash
docker run --rm -d --name redis-test -p 6380:6379 redis:8.10.3-alpine
TEST_REDIS_URL=redis://localhost:6380/0 bun run test
```

```ts
describe.skipIf(!TestRedis.available)("SessionStore against Redis", (): void => {
    let redis: TestRedis;
    beforeAll(async (): Promise<void> => { redis = await TestRedis.connect(); });
    beforeEach((): void => redis.reset());                    // default config and this file's key prefix
    afterEach(async (): Promise<void> => await redis.clear());
    afterAll(async (): Promise<void> => await redis.close());
});
```

`TestRedis.connect()` provides `configManager`, `logger` and `redisClient` – register further beans after it.
Two instances against one Redis (`SessionDispatcher.test.ts` → across instances): one bean set per instance, each
pinned with `BeanManager.triggerGetters()` after it was registered. An inbox message is handled by the bean set
registered last – as in a process, where every class has one bean – so start the receiving instance last. Close every
`RedisPubSubClient` in `afterEach`.
`redis.configure({GATEWAY_REPLAY_BUFFER_SIZE: "3"})` changes the config, `redis.raw` is a second connection to look at
the keys directly: `redis.ttl(key)`, `redis.exists(key)`, `redis.json(key)`.

## Docs tests

`test/docs/ProjectStructure.test.ts` compares the `src/` tree of the `project-structure` skill with the files in
`src/`; `ConfigManager.test.ts` compares `.env.example` with `envMappings`. When one fails, the code is right and the
document is behind – update the document, never the test. The protocol and configuration docs live on docs.twive.app
(repository `twive-app/docs`) and are not checked here – compare them by hand when the protocol or a variable changes.

## CI

The *Typecheck & ESLint* check runs `bun run test --coverage` against a Redis service and fails below 90 % of
functions or lines of all files together. A new file without tests can push it under – test it.
