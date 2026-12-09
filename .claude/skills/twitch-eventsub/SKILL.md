---
name: twitch-eventsub
description: How the EventSub Gateway talks to Twitch – twitch-dev-types, app credentials and tokens, the IDENTIFY setup (conduit, authorization subscriptions, bot user, subscriptionTypes), the webhook, scope-to-subscription rules and versions, grants, revokes and revocations, public subscriptions and /twitch/subscriptions, the background jobs (conduit check, token renewal, limit, cleanup), Twitch's rate limit (the request bucket per app in Redis, interactive and background priority) and debugging missing events. Use when touching src/twitch/, adding an EventSub type, scope or Helix call, or when events don't arrive.
---

# Twitch and EventSub

- Twitch types and endpoints come from **`twitch-dev-types`** (our own package, `twive-app/twitch-dev-types`). Names
  since v2: `API…` data objects, `REST<Method><Thing>QueryParams` / `…RequestBody` / `…ResponseBody`,
  `EventSubSubscriptionType`, `AccessTokenScopes`, `APIEndpoint`/`OAuth2Endpoint`. Missing or wrong types are fixed
  there and released – never declared locally.
- Every HTTP call to Twitch is a method of `src/twitch/TwitchClient.ts` with
  `AppAuth = {accessToken, clientId, priority}` – every Helix call goes through the app's request bucket
  ([Twitch's rate limit](#twitchs-rate-limit)).
- Source of truth for types, versions, conditions and scopes: the
  [EventSub reference](https://dev.twitch.tv/docs/eventsub/reference) – never from memory.

## IDENTIFY → application

```
GatewayHandler.identify
 ├─ AppAuthenticator.getCredentials()        client_credentials token, cached in app:<id>:token with a hash
 │                                            of the secret; renewed when < 1 day left; Twitch down → cached token
 ├─ AppBotUserService.updateBotUser()         missing = keep, null = remove, changed → GET /users (unknown → 4004);
 │                                            warns when it flaps between clients
 ├─ AppSetupService.updateSubscriptionTypes() stores subscriptionTypes (missing = keep) → changed?
 └─ AppSetupService.setupApplication()        markActive, one setup per app at a time across every instance
                                              (shareSetup in the process, the lock apps:<id>:setup between them):
       ├─ EventSubConduitManager.ensureConduit()   reuse the stored conduit or create one; shard 0 → our webhook
       │                                           (?client_id=…); orphaned conduits of OUR callback are deleted
       ├─ authorization subscriptions              user.authorization.grant/revoke (appSubscriptions)
       ├─ new conduit → restoreUserSubscriptions() + restorePublicSubscriptions()
       └─ bot or subscriptionTypes changed → EventSubReconcileService.reconcileSubscriptions()
             in the background, one run per app (+ one queued; the lock apps:<id>:reconcile across instances):
             deletes subscriptions of an old bot and of types no longer wanted, then creates what's missing
```

## Webhook → sessions

```
Twitch ─▶ EventSubWebhookController   POST /twitch/webhook/callback?client_id=…
           HMAC-SHA256(message id + timestamp + raw body) with TWITCH_WEBHOOK_SECRET, timingSafeEqual (else 403)
           challenge → answered; older than 10 min or a duplicate (EventSubWebhookStore) → 204, dropped;
           app without conduit → 410; otherwise 204 right away
       ─▶ EventSubMessageHandler      after answering; @ShutdownHook(30) waits for running ones
           notification from an old conduit → dropped; otherwise dispatched FIRST, then
             user.authorization.grant  → EventSubUserSubscriptionManager.userGranted() → USER_SUBSCRIBED
             user.authorization.revoke → userRevoked() (Twitch deletes the user's subscriptions itself)
           revocation → SUBSCRIPTION_REVOKED, a public one is forgotten, then by type and status:
             user.authorization.*                     → hasAuthorizationSubscriptions = false (conduit check restores)
             authorization_revoked, beta_maintenance  → resyncUser
             user_removed                             → userRemoved (not for bot chat subscriptions)
             version_removed                          → one error log: the gateway needs an update
```

Webhook rules: read the body once (`await request.text()`), verify, only then `JSON.parse` – re-serialised JSON
doesn't match the signature (invalid JSON after a valid signature → 400). Never `await` the processing before
answering. Redis down while de-duplicating → process anyway. One webhook secret serves every app; the `client_id`
query parameter says which app a message belongs to.

## Conduits

- One conduit with one webhook shard per app, created by the gateway (`App.conduitId`). Never touch conduits the
  developer made (Twitch allows 5 per client id): an orphan is only deleted when its shard points to our callback
  with this `client_id`.
- `AppConduitCheckService` (every 5 minutes on one instance – `lockService.tryRun`, apps with connected clients):
  enables a disabled shard again, replaces a deleted conduit with all its subscriptions
  (`AppSetupService.repairConduit`), restores revoked authorization subscriptions.
- `AppCleanupService` (hourly on one instance – `lockService.tryRun`): no client for `GATEWAY_INACTIVE_APP_DAYS` → the
  conduit is deleted; for `GATEWAY_APP_RETENTION_DAYS` → the app is removed from Redis.

## Subscriptions for authorized users

- `EventSubScopeService.forUser(scopes, botUserId, userId, transport, existing)` turns the granted scopes into
  subscription bodies using **`EventSubScopeRules.ts`**:
  - `alwaysSubscribed` – `stream.online`/`stream.offline` for every user, without a scope;
  - `scopeRules` – scope(s) → templates, with `requiresBot` (needs a `botUserId`) and `requiresScopes`; per scope the
    first matching rule applies, every type is created once;
  - `channel.moderate` is decided in `EventSubScopeService` (v1 with the moderator read scopes, v2 also with the
    warning scopes).
- Condition templates: `broadcaster`, `broadcasterAndModerator`, `chatAsBot` (`user_id` = the bot), `chatAsUser`,
  `user`.
- The app's `subscriptionTypes` filter at the source (`EventSubSubscriptionHelper.isWantedType`); only types for
  which `isCreatedForAuthorizedUsers()` is true may be listed.
- Existing subscriptions are compared by **type + version + condition**
  (`EventSubSubscriptionHelper.subscriptionKey`), never by type alone, and only those on the app's conduit count
  (`isOnConduit`).
- `EventSubSubscriptionManager.createSubscriptions()` treats 409 as success; everything Twitch refuses reaches the
  sessions as `SUBSCRIPTION_FAILED` (Twitch's message, never our request).
- One user's work runs strictly in order (`runForUser`: a queue per process, the lock `apps:<id>:users:<user>` across
  instances): grant, revoke, resync, restore. A revoke is remembered for an hour in
  `app:<id>:revocation:<user>` – a restore on any instance that read the scopes before skips the user.
- `EventSubLimitService` tracks Twitch's `max_total_cost` per app for logs and `/health`: every create or list
  response and the hourly check at :30 (one instance – `lockService.tryRun`) write the usage and its level to
  `app:<id>:usage` (`EventSubLimitStore`, TTL 2 h). The write returns the previous value (`SET … GET`), so only
  the instance that changes the level logs it; `/health` counts the apps near the limit from Redis on every instance.

### Adding a subscription type or scope

1. The type, its condition and event exist in `twitch-dev-types` (otherwise add them there first).
2. Add the template to the rule of the scope(s) Twitch requires ("Authorization" in the EventSub reference) in
   `EventSubScopeRules.ts`, one property per line.
3. **Version: the highest Twitch offers** – `"2"` over `"1"`, `"beta"` only when the type exists only as beta. A newer
   version that needs other scopes or conditions gets its own rule instead of breaking users without them. Bumping a
   type that is already subscribed changes its event – breaking for clients, put it into the *Upgrade notes*.
4. A case in `test/unit/twitch/eventsub/EventSubScopeService.test.ts` (and a flow when the behaviour changes).
5. Forwarding needs nothing – every type is dispatched as `toDispatchEventName(type)`; special handling goes into
   `EventSubMessageHandler`.

## Public subscriptions (`/twitch/subscriptions`)

`EventSubSubscriptionController` (`Authorization: Basic <client id>:<client secret>`) →
`EventSubPublicSubscriptionManager`:

- `POST`/`DELETE`: types that need no authorization (`publicSubscriptionRules`, e.g. `stream.online` for any channel)
  cost 1 each, are remembered in `app:<id>:subscriptions` and restored on every new conduit. A `DELETE` keeps a
  subscription the gateway needs for an authorized user anyway.
- `GET`: filters `user_id`, `type` and `status`, each with up to 10 values (repeated or comma separated; or within a
  filter, and between filters). Twitch takes one value of one filter per request, so the gateway sends one request per
  value of the first given filter (`subscriptionFilterParams`: user_id → type → status, in parallel), removes
  duplicates by id and checks the other filters itself (`matches`).

## Credentials and tokens

- The client secret is never stored or logged – only an HMAC-SHA256 of `clientId:clientSecret` (keyed with the
  webhook secret) next to the token. The app JSON holds no token.
- Only IDENTIFY/RESUME can renew a token (there is no stored secret): `AppTokenRenewalService` (hourly at :15, on every
  instance for its own sockets) sends RECONNECT (4012) to apps whose token expires within a day; their RESUME renews it,
  RESUMED hands it over.
- Background work gets the token with `AppAuthenticator.getAppAccessToken(clientId)` – `null` means it already
  logged, abort. Managers take the token as a parameter.

## Twitch's rate limit

Twitch gives every client id **one** bucket for app access token calls: 800 points, refilled evenly within a minute
(Ratelimit-Limit can say otherwise), a call costs 1. Every instance and the developer (READY hands out the token) share
it; user access tokens have a bucket per user. The OAuth endpoint (id.twitch.tv) is not part of it –
`AppAuthFailureLimiter` protects that one.

```
TwitchClient.helix(method, url, {accessToken, clientId, priority}, request)
 ├─ TwitchRateLimiter.acquire(clientId, priority)   points from the bucket or wait (one waiter per app and priority
 │    └─ TwitchRateLimitStore.take()                 per process asks Redis); Redis down → a bucket of this process
 ├─ HttpClient.exchange()                           the call, with the response headers
 ├─ TwitchRateLimiter.sync(clientId, headers)       bucket = min(own, Ratelimit-Remaining – developer's part), takes
 │                                                  over Ratelimit-Limit – also after an error response
 └─ 429 with Ratelimit-Remaining: 0 anyway          wait for Ratelimit-Reset (≤ 60 s): interactive 3 retries,
                                                    background until it goes through
```

- **The bucket** is `app:<clientId>:rate-limit` (HASH `tokens`, `updatedAt`, `limit`, TTL 10 min): Lua scripts in
  `TwitchRateLimitStore` on Redis's clock (`TIME`), the same math in `TwitchRateLimitHelper` for this process's own
  bucket while Redis is down (and for the tests). `TWITCH_RATE_LIMIT_SHARE` shrinks the gateway's bucket to
  `limit × share` (refilled at that rate) and subtracts the developer's part from `Ratelimit-Remaining`.
- **Every Helix call names its priority** – `AppAuth.priority` is required; manager methods used by both kinds take a
  `priority` parameter that defaults to `"background"`, so nothing uses the reserve by accident:
  - `interactive` – someone waits for the answer: IDENTIFY/RESUME (bot check in `AppBotUserService`, conduit and
    authorization subscriptions in `AppSetupService.setupApplication`) and `/twitch/subscriptions`
    (`EventSubPublicSubscriptionManager` list, create, delete). It may use the reserve, waits at most a minute for the
    bucket, gives up after 3 × 429 (no `SUBSCRIPTION_FAILED` for that – `createSubscriptions` marks it failed only).
  - `background` – everything else: grants, resyncs and restores (`EventSubUserSubscriptionManager`, always), restoring
    public subscriptions, the reconcile, the conduit check and its repair, the limit check, the cleanup. It leaves
    `TWITCH_RATE_LIMIT_RESERVE` points and waits as long as it takes – the rate limit never fails it.
  - An IDENTIFY that creates a conduit sets up the conduit interactively, then restores the users as background work.
- **Shutdown:** `TwitchRateLimiter.stop()` (`@ShutdownHook(5)`, before the gateway and the webhook processing wait for
  running work) ends every wait with `TwitchRateLimitHelper.abortedError()`. Code that catches Twitch errors rethrows
  it (`TwitchRateLimitHelper.isAborted`), so loops stop instead of logging every remaining user, and logs nothing for
  it.
- **Visible:** `twitch_rate_limit_throttled_total{priority}` and `twitch_rate_limit_wait_seconds_total{priority}`
  (waits for the bucket), `twitch_rate_limit_waits_total` (real 429s), `gateway.applicationsRateLimited` in `/health`
  (apps below the reserve, from Redis), one `info` per app and minute when background work waits longer than 5 s.

## Debugging missing events

1. `GET /twitch/subscriptions` or Helix `GET /eventsub/subscriptions`: does the subscription exist, `enabled`, on our
   conduit? Is the type in the app's `subscriptionTypes`?
2. Helix `GET /eventsub/conduits/shards?conduit_id=…`: shard `enabled`, callback right?
3. `LOG_DEBUG=true`: webhook received, signature ok, dropped as duplicate, old or from an old conduit?
4. The session's `events` filter; `SUBSCRIPTION_FAILED` and `USER_SUBSCRIBED.failed` in the client.
