---
name: gateway-protocol
description: The WebSocket protocol of the EventSub Gateway and its implementation – frame format, opcodes, close codes 4000–4013, IDENTIFY and READY, sharding, RESUME and the replay buffer, sequence numbers, heartbeats, RECONNECT, INVALID_SESSION, gateway events (USER_SUBSCRIBED, SUBSCRIPTION_FAILED, SUBSCRIPTION_REVOKED), the session invariants and how to change the protocol without breaking clients. Use when touching src/gateway/, the protocol reference on docs.twive.app or the example client, or when answering how clients connect.
---

# Gateway protocol

The protocol is **public API**. `src/gateway/GatewayProtocol.ts` (the code) and the docs for app developers on
docs.twive.app (`eventsub-gateway/reference/` and `guides/` in the repository `twive-app/docs`, with the client in
`examples/eventsub-gateway-client.mjs`) always describe the same protocol – change them together.

## Components

```
GatewayServer        Bun.serve WebSocket: upgrade, connection limits, ?v=, JSON parsing, rate limit, close, shutdown
 └─ GatewayHandler   the @OpCode methods: HEARTBEAT, IDENTIFY, RESUME (routing + validation of d: GatewayBeanDecorators)
     ├─ ConnectionAuthService the steps IDENTIFY and RESUME share: claim the pending entry, auth failure limit,
     │                        rejected credentials, errors → INVALID_SESSION, metric, session onto the connection
     ├─ ConnectionRegistry   the sockets of this process: send, backlog, rate limit, heartbeat and identify timeouts
     ├─ ConnectionStore      pending-connection:<id> before IDENTIFY, app:<id>:connection:<id> after – both
     │                       with the instanceId of the process that has the socket
     └─ SessionStore         sessions, sequence numbers, replay buffers (Lua in SessionStoreScripts)
SessionDispatcher    an event to every session of an app – the only way other code reaches clients; sockets on other
                     instances get it through their inbox ("dispatch", see InstanceManager)
```

## Frames and lifecycle

Every frame is `{op, d, s, t}` with all four keys (`GatewayProtocol.createPayload()`); `s` and `t` only for DISPATCH.

connect (`?v=1`) → HELLO `{heartbeatInterval}` → IDENTIFY (op 1) or RESUME (op 2) within `GATEWAY_IDENTIFY_TIMEOUT`
(else 4003) → READY, or the replay + RESUMED → DISPATCHes. The client sends HEARTBEAT (op 4, `d` = last `s`) every
interval, the server answers HEARTBEAT_ACK (op 5); no heartbeat for 1.5 × the interval → 4008.

| Op | Name     | Direction | Op | Name            | Direction |
|----|----------|-----------|----|-----------------|-----------|
| 0  | HELLO    | server    | 4  | HEARTBEAT       | client    |
| 1  | IDENTIFY | client    | 5  | HEARTBEAT_ACK   | server    |
| 2  | RESUME   | client    | 6  | RECONNECT       | server    |
| 3  | DISPATCH | server    | 7  | INVALID_SESSION | server    |

Close codes (`GatewayCloseCode`):

| Code | Meaning                                             | Code | Meaning                                               |
|------|-----------------------------------------------------|------|-------------------------------------------------------|
| 4000 | unknown error, client too slow                      | 4007 | rate limited (messages, connections, blocked address) |
| 4001 | unknown opcode                                      | 4008 | heartbeat timeout                                     |
| 4002 | decode error                                        | 4009 | invalid API version (`?v=`)                           |
| 4003 | not authenticated (no IDENTIFY in time)             | 4010 | invalid `events` / `subscriptionTypes`                |
| 4004 | authentication failed (also an unknown `botUserId`) | 4011 | session resumed on another connection                 |
| 4005 | already authenticated                               | 4012 | reconnect requested (token renewal)                   |
| 4006 | invalid sequence                                    | 4013 | invalid `shard`                                       |

`sessionInvalidatingCloseCodes` (1000, 1001, 4004, 4006, 4009, 4010, 4013) end the session; every other close keeps it
resumable for `GATEWAY_RESUME_TIMEOUT`.

## IDENTIFY and READY

- `d`: `clientId`, `clientSecret`, optional `botUserId` (missing = keep the stored one, `null` = remove), `events`
  (filter of this session) and `subscriptionTypes` (per application: only these types are subscribed for authorized
  users; missing = keep, `null` = all). Both lists accept dispatch names or EventSub types; `subscriptionTypes` are
  stored as sorted EventSub types, and a type the gateway never creates for users closes with 4010. The last IDENTIFY
  of an app wins. Optional `shard` `[id, count]` (`0 ≤ id < count ≤ GatewayProtocol.maxShardCount`, else 4013 before
  the credentials are checked), stored in the session as `{id, count}` – an object, the Lua scripts must not touch
  arrays.
- READY `{v, sessionId, application: {clientId, botUserId, conduitId, accessToken, subscriptionTypes},
  authorizedUserIds, events, shard}` – with a shard, `authorizedUserIds` only of its channels; RESUMED
  `{sessionId, replayed, accessToken}` – both hand the current app access token to the client.
- Credentials (`AppAuthenticator.getCredentials()`): `valid`; `invalid` (Twitch 400/401/403) → 4004, counted by
  `AppAuthFailureLimiter` on every instance together – beyond `GATEWAY_AUTH_FAILURE_LIMIT` the address gets 4007;
  `unavailable` (network, timeout, 429, 5xx) → INVALID_SESSION "Twitch is unavailable, try again later", not counted –
  while a cached token of the same secret is still valid, it is used instead.
- What IDENTIFY sets up on the Twitch side (conduit, subscriptions) is in `twitch-eventsub`.

## Events

- Gateway events (`GatewayDispatchEvent`): `READY` and `RESUMED` (`lifecycleEvents`: not sequenced, never buffered,
  never filtered), `SUBSCRIPTION_REVOKED`, `SUBSCRIPTION_FAILED`, `USER_SUBSCRIBED` (`{userId, reason: "grant" |
  "resync", events, failed}` once a user's subscriptions are set up).
- Every EventSub type is dispatched as `GatewayProtocol.toDispatchEventName(type)` (`channel.chat.message` →
  `CHANNEL_CHAT_MESSAGE`) with Twitch's `event` object unchanged as `d`.
- `dispatchEventNames` is what a client may put into `events`: every EventSub type plus the three gateway events.
- **Every `sessionDispatcher.dispatch()` names the channel of the event** (`routingUserId`, null = no channel →
  shard 0): Twitch events by `EventSubSubscriptionHelper.getRoutingUserId(subscription, event)` (the condition's
  broadcaster/user, a raid's `to_`/`from_`, the event's `user_id` for authorization grant/revoke), gateway events by
  their user. `GatewayProtocol.shardOf(userId, count)` = user id % count (BigInt) is public API – docs.twive.app →
  `guides/sharding` documents it for clients, never change it. The dispatch script computes the same remainder digit by digit
  (Lua numbers can't hold every id). An event no session took counts as `events_unrouted`.

## Session invariants – keep them

- A session belongs to one application; every session of an app gets its events, filtered by its `events` and – if it
  has one – its shard. READY/RESUMED pass no filter and no shard.
- Session and connection state lives in Redis, nothing is mirrored in memory – a restarted process continues from
  Redis.
- `seq` is per session, starts at 1, changes only by `INCR` in the dispatch script and only for sequenced events.
- A dispatch = session index + one Lua script (`SessionStoreScripts.dispatch`) that drops expired sessions, applies
  the filter, increments and appends to the buffer (trimmed to `GATEWAY_REPLAY_BUFFER_SIZE`) atomically. Per socket,
  `SessionDispatcher` drops an `s` already sent and fills gaps from the buffer – every event exactly once, in order.
  Detached sessions keep buffering.
- A session records the instance that has its socket (`instanceId`, set by IDENTIFY and RESUME); the dispatch script
  returns it per session. Sockets of this instance get the event directly, the others through one "dispatch" message
  per instance (`instanceManager.send`) – the receiver delivers with the same rules (order, gaps, duplicates). The
  message may be lost: every HEARTBEAT returns the session's `seq` from Redis, and a socket behind it is caught up from
  the buffer (`SessionDispatcher.catchUp`) – at the latest one heartbeat interval later.
- Session, `:seq` and `:buffer` share one TTL: attached = resume timeout + 2 heartbeat intervals (renewed by every
  heartbeat), detached = resume timeout.
- Closing a connection detaches or destroys its session only while the session still points to that connection
  (owner-guarded Lua).
- RESUME: `seq` greater than the session's sequence → 4006. The session is pointed to the new connection **before**
  the buffer is read (one transaction with the promotion pending → connection), then the replay of `s > seq`, RESUMED,
  and only then the socket gets its `clientId`/`sessionId` – never put an `await` between that transaction and
  sending the replay. A gap in the buffer → INVALID_SESSION `{resumable: false}`. A session still attached to another
  socket is taken over: 4011 for the old one – on this instance right away, on another one through a "replace-session"
  message, closed there only while that socket still holds the session.
- INVALID_SESSION keeps the socket open and renews `pending-connection:<id>`, so the client can IDENTIFY again.
  `authenticating` in the pending JSON (compare-and-set) rejects a parallel IDENTIFY/RESUME. A Redis failure during
  IDENTIFY or RESUME answers INVALID_SESSION – never a half set-up session.
- Timeouts come from the `*/5 * * * * *` `@Cron` of `ConnectionRegistry`: heartbeats from memory, the identify
  timeout from the pending keys in one pipeline; while Redis is down the tick is skipped.
- RECONNECT (op 6): on shutdown (`@ShutdownHook(10)`: stop accepting, detach every session, RECONNECT, close 1012)
  and a day before an app access token expires (`AppTokenRenewalService` → `ConnectionRegistry.reconnectApp()`:
  RECONNECT + 4012 – the RESUME renews the token).
- Detach of instances that are gone: on startup (`@OnRedisReady`) and every 15 s on one instance (`@Cron` +
  `lockService.tryRun`), `SessionStore.detachDeadInstances()` detaches every session whose connection belongs to an
  instance without a sign of life – or has neither a connection record nor a pending entry (during a RESUME the pending
  entry tells the instance). Sessions of running instances stay attached; the detach is owner-guarded.

## Bun WebSocket server

- `fetch` upgrades every request (`server.upgrade(request, {data})`); plain HTTP gets 426. Limits and the `v` check
  happen there (`ConnectionLimitManager.acquire()`: this instance's counts, the auth block it last saw); a rejected
  socket is still upgraded and closed in `open()` with its code (4007, 4009) – no registry entry, no Redis key, no
  HELLO. Every counted connection is released exactly once.
- `open()` then counts the connection against its address on every instance (`acquireAcrossInstances`, one Lua
  script; `sharedSlot` on the socket data) before the pending entry and HELLO – beyond the limit 4007. The close gives
  the slot back; the slots of a gone instance are undone by `ConnectionLimitManager.releaseGoneInstances()` (every
  15 s, on one instance). Without Redis only this instance's count applies. IDENTIFY and RESUME read the auth block
  from Redis first (`closeIfAuthBlocked`).
- `maxPayloadLength` = `GATEWAY_MAX_PAYLOAD_SIZE` (Bun closes larger messages with 1009), `idleTimeout: 0`,
  `perMessageDeflate: false`. A slow reader whose backlog exceeds half the replay buffer is closed with 4000.
- Never Bun's pub/sub for dispatches – every session has its own sequence, buffer and filter.
- Close reasons are cut to 123 bytes – keep them short.
- Shutdown: `server.stop()` first – it closes only the listener, open WebSockets stay –, so the load balancer sends
  new clients to the other instances; a request that still arrives gets 503, a socket that still opens RECONNECT +
  1012. Then RECONNECT to every connection, up to 2 s for the close handshakes, `server.stop(true)`, and a second
  detach for sessions an IDENTIFY or RESUME attached meanwhile.

## Changing the protocol

Additive changes (a new event, field, opcode or close code) are a minor release; renaming or removing something or
changing its meaning is breaking.

1. **Gateway event:** a member of `GatewayDispatchEvent`; filterable → `dispatchEventNames`; unsequenced →
   `lifecycleEvents`. Send it with `sessionDispatcher.dispatch(clientId, event, data)`.
2. **Twitch event:** nothing to do here – every type is forwarded; subscribing to it is in `twitch-eventsub`.
3. **Client opcode:** `GatewayOpCode` + a zod schema in `GatewayProtocol.ts`, an `@OpCode(op, schema)` method in
   `GatewayHandler` (decide whether it's allowed before authentication).
4. **Close code:** the next free number (never renumber, no gaps); decide about `sessionInvalidatingCloseCodes`.
5. **Breaking change:** bump `GatewayProtocol.version`, keep the old version working through `?v=`, document both.
6. New settings go into the `gateway` section of the configuration (checklist in `code-conventions`).
7. Every change: the reference on docs.twive.app (payloads and opcodes, close codes with the reconnect behaviour,
   events, payload examples) in a pull request to `twive-app/docs`, the example client when clients have to react,
   tests, and the *Upgrade notes* of the pull request.

## Trying it by hand

`bun run dev` with a local Redis, then `bun examples/eventsub-gateway-client.mjs` with `TWITCH_CLIENT_ID`,
`TWITCH_CLIENT_SECRET` and optionally `GATEWAY_URL`, `TWITCH_BOT_USER_ID`, `SUBSCRIPTION_TYPES`, `EVENTS`: HELLO,
IDENTIFY → READY, HEARTBEAT_ACK; kill the socket → RESUME replays → RESUMED; stop the gateway → RECONNECT + 1012.
