# Gateway documentation

The EventSub Gateway delivers Twitch EventSub events to your app over a single WebSocket. The gateway receives
Twitch's webhooks and takes care of the conduit and the subscriptions – your app needs no public endpoint of its own
and keeps no subscription bookkeeping.

```
wss://<gateway-host>/?v=1
```

The host is the one of your gateway – e.g. `wss://gateway.example.com` behind your reverse proxy (see the
[setup guide](SETUP.md)), locally `ws://localhost:3001`. To RESUME, you connect to the same URL again.

| Query parameter | Value |   Required  | Description                                                                                                                                       |
|-----------------|-------|:-----------:|---------------------------------------------------------------------------------------------------------------------------------------------------|
| `v`             | `1`   | recommended | API version your client speaks – without it, you always get the latest version. Any other value closes the connection with [`4009`](#close-codes) |

Always send `v`: when a future version changes the protocol, a client that asks for `v=1` gets a clear `4009` instead
of silently breaking.

## How it works

1. You connect and **IDENTIFY** with the client id + secret of your Twitch application.
2. The gateway creates an EventSub [conduit](https://dev.twitch.tv/docs/eventsub/handling-conduit-events/) for your
   application, subscribes to `user.authorization.grant`/`revoke` and points the conduit to its own webhook.
3. Whenever a user authorizes your application, the gateway subscribes to every event the granted scopes allow – or
   only to your `subscriptionTypes` – and then sends `USER_SUBSCRIBED`; from then on the user's events arrive.
4. Every EventSub notification is forwarded to all sessions of your application as a **DISPATCH**.
5. While a client is connected, the gateway checks the conduit every 5 minutes: a shard Twitch disabled after delivery
   failures is enabled again, a conduit Twitch deleted is replaced and every subscription is created again. Events in
   between are lost, and `application.conduitId` from READY is outdated after a replacement.

If no client of your application is connected for a while (30 days by default), the gateway deletes its conduit and
Twitch stops sending events. Your next IDENTIFY sets everything up again – only users who authorized your application
in between have to authorize it again. After a longer time (180 days by default) the gateway forgets your application
completely, and all users have to authorize it again (see [inactive apps](SETUP.md#inactive-apps)).

## Payloads

Every frame is a JSON text message. What you send may be up to 4 KiB (`GATEWAY_MAX_PAYLOAD_SIZE`) – the frames of the
server have no such limit, an event is as large as Twitch sent it.

| Field | Type            | Description                                          |
|-------|-----------------|------------------------------------------------------|
| `op`  | integer         | [Opcode](#opcodes)                                   |
| `d`   | any \| null     | Payload data                                         |
| `s`   | integer \| null | Sequence number – only for sequenced DISPATCH events |
| `t`   | string \| null  | Event name – only for DISPATCH                       |

The server always sends all four fields; you only need to send `op` and `d`.

## Opcodes

| Code | Name            | Direction | Description                                      |
|------|-----------------|-----------|--------------------------------------------------|
| 0    | HELLO           | ←         | Sent right after connecting                      |
| 1    | IDENTIFY        | →         | Start a new session                              |
| 2    | RESUME          | →         | Resume a disconnected session                    |
| 3    | DISPATCH        | ←         | An event was dispatched                          |
| 4    | HEARTBEAT       | →         | Keep the connection alive                        |
| 5    | HEARTBEAT_ACK   | ←         | Acknowledges a HEARTBEAT                         |
| 6    | RECONNECT       | ←         | Reconnect and RESUME (e.g. the gateway restarts) |
| 7    | INVALID_SESSION | ←         | IDENTIFY/RESUME did not work, IDENTIFY again     |

## Connection lifecycle

```
client                                   gateway
  | ---------- connect -------------------> |
  | <--------- HELLO {heartbeatInterval} -- |
  | ---------- IDENTIFY ------------------> |
  | <--------- DISPATCH READY ------------- |
  | ---------- HEARTBEAT (every interval) > |
  | <--------- HEARTBEAT_ACK -------------- |
  | <--------- DISPATCH CHANNEL_… (s=1) --- |
```

### HELLO (op 0)

```json
{
    "op": 0,
    "d": {
        "heartbeatInterval": 41250
    },
    "s": null,
    "t": null
}
```

### HEARTBEAT (op 4)

Send a heartbeat every `heartbeatInterval` milliseconds (41250 by default). `d` is the last sequence number you
received, or `null`. The server answers every heartbeat with HEARTBEAT_ACK (op 5). Once you are identified and no
heartbeat arrives for 1.5 × `heartbeatInterval`, the server closes the connection with `4008`; the session stays
resumable.

```json
{
    "op": 4,
    "d": 42
}
```

### IDENTIFY (op 1)

Send IDENTIFY or RESUME within 30 seconds after connecting, otherwise the connection is closed with `4003`.

```json
{
  "op": 1,
  "d": {
    "clientId": "your twitch client id",
    "clientSecret": "your twitch client secret",
    "botUserId": "123456789",
    "subscriptionTypes": ["channel.chat.message", "stream.online", "stream.offline"],
    "events": ["CHANNEL_CHAT_MESSAGE", "STREAM_ONLINE"]
  }
}
```

| Field               | Required | Description                                                                                                                                                                                                                                                                                              |
|---------------------|----------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `clientId`          | yes      | Client id of your Twitch application                                                                                                                                                                                                                                                                     |
| `clientSecret`      | yes      | Client secret – only used to obtain an app access token, the gateway stores a hash, never the secret                                                                                                                                                                                                     |
| `botUserId`         | no       | User id of your bot account – needed for chat events via the `channel:bot` scope. Omit it to keep the stored value, send `null` to remove it. An unknown user closes the connection with `4004`                                                                                                          |
| `subscriptionTypes` | no       | Only subscribe to these types for authorized users (dispatch name or EventSub type, up to 250). Omit it to keep the stored value, send `null` for every type the scopes allow. An unknown name – or a type the gateway never creates for a user, e.g. `channel.raid` – closes the connection with `4010` |
| `events`            | no       | Only receive these events (dispatch name or EventSub type, up to 250). Omit to receive everything. An unknown name closes the connection with `4010` – how it differs from `subscriptionTypes`: [below](#subscriptiontypes-or-events)                                                                    |
| `shard`             | no       | `[id, count]`: only receive the events of the channels whose user id % `count` is `id` – for one application with many channels in several processes, see [sharding](#sharding). Omit to receive every channel. Anything but `0 ≤ id < count ≤ 256` closes the connection with `4013`                    |

The answer is READY, or INVALID_SESSION if the application could not be set up. Wrong credentials close the
connection with `4004`; if Twitch can't be reached to check them, you get INVALID_SESSION "Twitch is unavailable, try
again later" instead – your credentials are fine, IDENTIFY again after a few seconds. (While the gateway still holds a
valid app access token for the same secret, it uses that one and a Twitch outage doesn't stop the IDENTIFY.)

The bot belongs to your application, not to the session: every session of the application uses the last `botUserId`
that was sent. You get the id with `GET https://api.twitch.tv/helix/users?login=<bot>`, or you already know it as
`sender_id` from `POST /helix/chat/messages`. When it changes, the chat subscriptions of all users move to the new bot
in the background.

`subscriptionTypes` belongs to your application as well. When the list changes, the gateway deletes the subscriptions
of your authorized users that no longer fit and creates the new ones in the background. The
`user.authorization.grant`/`revoke` subscriptions and the subscriptions you created over
[HTTP](#subscribing-to-other-channels-http) are never touched.

#### `subscriptionTypes` or `events`?

Both narrow down what you get, but in different places: `subscriptionTypes` decides what your application receives
from Twitch at all, `events` decides which of it reaches one connection.

|                    | `subscriptionTypes`                                                               | `events`                                                                                                                                                                           |
|--------------------|-----------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Belongs to         | your application – every session uses the last list sent                          | this one session – kept across RESUME                                                                                                                                              |
| Works              | at Twitch: a type that isn't listed is never subscribed                           | in the gateway: events that arrive aren't sent to this session                                                                                                                     |
| Subscription limit | only the listed types count against it                                            | no effect – the subscriptions exist anyway                                                                                                                                         |
| Applies to         | EventSub types of your authorized users                                           | every dispatch event: EventSub types, also of your [HTTP subscriptions](#subscribing-to-other-channels-http), and `SUBSCRIPTION_REVOKED`, `SUBSCRIPTION_FAILED`, `USER_SUBSCRIBED` |
| Replay buffer      | –                                                                                 | holds only the events that pass the filter, so RESUME replays only those                                                                                                           |
| Changing it        | the gateway deletes and creates the subscriptions of your users in the background | takes effect with the next IDENTIFY                                                                                                                                                |

Which one you need:

- **One client:** use `subscriptionTypes` and leave `events` out. What isn't subscribed doesn't arrive, and it costs
  nothing.
- **Several clients of one application that share the work** – e.g. a chat bot and a separate service for alerts:
  `subscriptionTypes` is everything the application needs, and every client picks its part with `events`. Send the
  same `subscriptionTypes` from every client, or send it from one and omit it in the others – two clients with
  different lists would delete and create the subscriptions on every IDENTIFY. The `d` of the chat bot's IDENTIFY:

  ```json
  {
      "clientId": "…",
      "clientSecret": "…",
      "subscriptionTypes": ["channel.chat.message", "channel.follow", "channel.subscribe"],
      "events": ["CHANNEL_CHAT_MESSAGE"]
  }
  ```

  and of the alert service's – the same `subscriptionTypes`, other `events`:

  ```json
  {
      "clientId": "…",
      "clientSecret": "…",
      "subscriptionTypes": ["channel.chat.message", "channel.follow", "channel.subscribe"],
      "events": ["CHANNEL_FOLLOW", "CHANNEL_SUBSCRIBE"]
  }
  ```

- **One application with very many channels in several processes of the same client:** not `events` – every process
  would get every channel. Give each process a [shard](#sharding) instead.
- **Gateway events or HTTP subscriptions:** `SUBSCRIPTION_REVOKED`, `SUBSCRIPTION_FAILED`, `USER_SUBSCRIBED` and the
  events of the subscriptions you created over [HTTP](#subscribing-to-other-channels-http) can only be filtered with
  `events` – list them there, or they are left out once you send a filter.

#### Sharding

An application with very many channels can split them over several processes: every process sends IDENTIFY with
its own `shard` – `[0, 3]`, `[1, 3]` and `[2, 3]` for three – and gets only the events of its channels. Every event of
a channel goes to the same shard, in order. Which shard a channel belongs to is a fixed formula, so every process (and
anything else of yours, e.g. a dashboard that wants to reach the bot of a channel) can work it out itself:

```
shard = channel user id % shard count
```

| Channel (user id) | With 3 shards     |
|-------------------|-------------------|
| `141981764`       | 141981764 % 3 = 2 |
| `12826`           | 12826 % 3 = 1     |
| `44322889`        | 44322889 % 3 = 1  |

User ids are strings of digits that may exceed what a 64-bit float holds exactly – compute with integers:

```js
const shardOf = (userId, shardCount) => Number(BigInt(userId) % BigInt(shardCount));
```

```python
def shard_of(user_id: str, shard_count: int) -> int:
    return int(user_id) % shard_count
```

The channel of an event is the user its subscription is for:

| Event                                                   | Channel                                                                         |
|---------------------------------------------------------|---------------------------------------------------------------------------------|
| Channel and stream events                               | `broadcaster_user_id` of the subscription's condition                           |
| `CHANNEL_RAID`                                          | `to_broadcaster_user_id` or `from_broadcaster_user_id` – the one you subscribed |
| User events (`USER_UPDATE`, `USER_WHISPER_MESSAGE` …)   | `user_id` of the condition                                                      |
| `USER_AUTHORIZATION_GRANT`, `USER_AUTHORIZATION_REVOKE` | `user_id` of the event                                                          |
| `USER_SUBSCRIBED`                                       | `userId`                                                                        |
| `SUBSCRIPTION_REVOKED`, `SUBSCRIPTION_FAILED`           | the user of the condition                                                       |
| Events of no channel (e.g. extensions, drops)           | none – always shard 0                                                           |

What else to know:

- **READY** has the session's `shard`, and `authorizedUserIds` holds only the users of its channels. A user who
  authorizes the application later arrives at their shard as `USER_AUTHORIZATION_GRANT` and `USER_SUBSCRIBED`.
- **RESUME** keeps the shard of the session; a new shard needs a new IDENTIFY. The replay buffer only holds the
  shard's events.
- **`shard` and `events` work together:** the shard picks the channels, `events` the events of them.
- **A shard without a connected session** buffers its events like any session waiting for RESUME – the other shards
  don't take them over. A shard nobody identified with gets nothing: start every shard from `0` to `count - 1`. The
  gateway counts such events as `events_unrouted` ([metrics](SETUP.md#prometheus)).
- **Sessions without `shard`** get every channel, next to the sharded ones – e.g. a monitoring service.
- **Two sessions with the same shard** both get its events.
- **Changing the number of shards** works without a gap, because several counts may be used at once: start the new
  processes (e.g. `[0, 6]` … `[5, 6]`), and once they are READY, stop the old ones (`[0, 3]` … `[2, 3]`). In between,
  both get the same events.

### READY (DISPATCH)

```json
{
  "op": 3,
  "t": "READY",
  "s": null,
  "d": {
    "v": 1,
    "sessionId": "2b6c3e64-…",
    "application": {
      "clientId": "…",
      "botUserId": "123456789",
      "subscriptionTypes": null,
      "conduitId": "…",
      "accessToken": "app access token"
    },
    "authorizedUserIds": ["111", "222"],
    "events": null,
    "shard": null
  }
}
```

| Field                           | Description                                                                     |
|---------------------------------|---------------------------------------------------------------------------------|
| `v`                             | API version of the connection                                                   |
| `sessionId`                     | Your session – keep it for RESUME                                               |
| `application.botUserId`         | User id of your bot account, or `null`                                          |
| `application.subscriptionTypes` | The types subscribed for authorized users (EventSub types), or `null` for all   |
| `application.conduitId`         | The EventSub conduit the gateway manages for your application                   |
| `application.accessToken`       | A valid app access token for your own Helix calls (renewed with RESUMED, below) |
| `authorizedUserIds`             | Users who have authorized your application so far – with a shard, only its own  |
| `events`                        | Your event filter as dispatch names, or `null` for all events                   |
| `shard`                         | Your shard as `[id, count]`, or `null` for every channel                        |

Store `sessionId` and the last `s` you received – you need both to RESUME.

**Rate limit:** with `application.accessToken` you share Twitch's request bucket of your client id with the gateway –
800 points a minute for all app access tokens of the client id together, a second app token adds none. The gateway
paces itself and waits when you have used the bucket up, so heavy use of it slows down subscribing your users. For
many calls of your own, use user access tokens where the endpoint allows it (Twitch counts them per user), or ask the
operator to lower `TWITCH_RATE_LIMIT_SHARE` – it keeps part of the bucket free for you (see
[Twitch's rate limit](SETUP.md#twitchs-rate-limit)).

### DISPATCH events

Every EventSub subscription type becomes an event name: upper case, dots replaced by underscores.
`d` is the `event` object of the EventSub notification, unchanged.

| EventSub type              | Dispatch event             |
|----------------------------|----------------------------|
| `channel.chat.message`     | `CHANNEL_CHAT_MESSAGE`     |
| `stream.online`            | `STREAM_ONLINE`            |
| `user.authorization.grant` | `USER_AUTHORIZATION_GRANT` |
| …                          | …                          |

Additional gateway events:

| Event                  | Sequenced | Description                                                                                     |
|------------------------|-----------|-------------------------------------------------------------------------------------------------|
| `READY`                | no        | Answer to IDENTIFY                                                                              |
| `RESUMED`              | no        | Answer to RESUME, after all missed events were replayed (`d`: sessionId, replayed, accessToken) |
| `SUBSCRIPTION_REVOKED` | yes       | Twitch revoked a subscription (`d`: id, type, version, status, condition)                       |
| `SUBSCRIPTION_FAILED`  | yes       | A subscription couldn't be created (`d`: type, version, condition, status, message) – see below |
| `USER_SUBSCRIBED`      | yes       | A user's subscriptions are set up (`d`: userId, reason, events, failed) – see below             |

Sequence numbers start at 1, are counted per session and arrive without gaps. If you ever see a gap in `s`, close
the connection (e.g. with `4000`), connect again and RESUME with the last `s` you received.

#### SUBSCRIPTION_REVOKED

Sent to every session of your application for every subscription Twitch revokes; `status` says why. The gateway
acts on it itself – you don't have to subscribe again:

| `status`                | What the gateway does                                                                                                                                                                                                             |
|-------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `authorization_revoked` | Asks Twitch whether the user still authorizes your application – after a password change it does, and the gateway creates the subscriptions again; after a real revoke nothing is created and `USER_AUTHORIZATION_REVOKE` follows |
| `beta_maintenance`      | Same as `authorization_revoked` – the subscriptions are created again                                                                                                                                                             |
| `user_removed`          | The account no longer exists – the gateway forgets the user                                                                                                                                                                       |
| `version_removed`       | Nothing is created again – the gateway logs an error, it needs an update for the new version                                                                                                                                      |
| `chat_user_banned`      | Nothing – the bot was banned from the chat; its chat subscription returns with the next restore                                                                                                                                   |

If the revoked subscription is `user.authorization.grant`/`revoke`, the gateway subscribes to them again within 5
minutes while a client is connected (otherwise on the next IDENTIFY). A revoked
[public subscription](#subscribing-to-other-channels-http) is forgotten.

#### SUBSCRIPTION_FAILED

Sent to every session of your application when the gateway can't create a subscription – e.g. after a user authorized
your application, or when the bot or the `subscriptionTypes` changed. `status` is the HTTP status Twitch answered with
(`null` if Twitch couldn't be reached), `message` is Twitch's own error message.

```json
{
  "op": 3,
  "t": "SUBSCRIPTION_FAILED",
  "s": 7,
  "d": {
    "type": "channel.chat.message",
    "version": "1",
    "condition": {
        "broadcaster_user_id": "111",
        "user_id": "999"
    },
    "status": 403,
    "message": "subscription missing proper authorization"
  }
}
```

The gateway doesn't retry on its own. A `403` usually means a missing scope or a bot that isn't allowed in the
channel, a `429` that one of Twitch's subscription limits was reached – `message` says which. Once the cause is fixed,
the user authorizing your application again creates the missing subscriptions. Failures while the gateway sets up
your application during an IDENTIFY happen before your session exists – they are only logged.

#### USER_SUBSCRIBED

`USER_AUTHORIZATION_GRANT` arrives as soon as Twitch sends it – before the gateway has created the user's
subscriptions. `USER_SUBSCRIBED` follows once it has: from then on the user's events arrive.

```json
{
  "op": 3,
  "t": "USER_SUBSCRIBED",
  "s": 9,
  "d": {
    "userId": "111",
    "reason": "grant",
    "events": ["CHANNEL_BITS_USE", "CHANNEL_CHAT_MESSAGE", "CHANNEL_CHEER", "STREAM_OFFLINE", "STREAM_ONLINE"],
    "failed": []
  }
}
```

| Field    | Description                                                                                                                                           |
|----------|-------------------------------------------------------------------------------------------------------------------------------------------------------|
| `reason` | `grant`: the user authorized your application; `resync`: the gateway created subscriptions again that Twitch had revoked (see `SUBSCRIPTION_REVOKED`) |
| `events` | Every event of the user's channel the gateway is subscribed to now – existing ones included, sorted                                                   |
| `failed` | Events that couldn't be created; each one came as `SUBSCRIPTION_FAILED` before                                                                        |

Users restored while the gateway sets up your application (IDENTIFY, a new conduit) get no `USER_SUBSCRIBED` –
`authorizedUserIds` in READY lists them.

### RESUME (op 2)

If the connection drops, connect to the same URL again and send RESUME instead of IDENTIFY. The server replays every
event you missed in order, with its original `s`, followed by `RESUMED`.

```json
{
  "op": 2,
  "d": {
    "clientId": "…",
    "clientSecret": "…",
    "sessionId": "2b6c3e64-…",
    "seq": 42
  }
}
```

`seq` is the last sequence number you received (`0` if none). A session stays resumable for 2 minutes after its
connection closed, also across gateway restarts. The server keeps the last 500 events per session; if you missed
more, or the session expired, you receive INVALID_SESSION. If the session is still attached to another connection,
that connection is closed with `4011`. (2 minutes and 500 events are the defaults, see `GATEWAY_RESUME_TIMEOUT` and
`GATEWAY_REPLAY_BUFFER_SIZE` in the [configuration](CONFIGURATION.md).)
As with IDENTIFY, wrong credentials close the connection with `4004`, and a Twitch outage answers with INVALID_SESSION
"Twitch is unavailable, try again later".

### RECONNECT (op 6)

Right after RECONNECT the server closes the connection – connect again and RESUME:

- `1012`: the gateway is about to restart.
- `4012`: only your connections should reconnect. The gateway never stores your client secret, so only an IDENTIFY or
  RESUME can renew the app access token (Twitch's last about 60 days). A day before it expires, a connection that is
  still open gets RECONNECT; the RESUME renews the token and `RESUMED` carries the new `accessToken` – use it from then
  on instead of the one from READY.

### INVALID_SESSION (op 7)

```json
{
    "op": 7,
    "d": {
        "resumable": false,
        "message": "Session not found or expired, IDENTIFY again"
    },
    "s": null,
    "t": null
}
```

The server sends this when IDENTIFY or RESUME did not work (session expired, too many missed events, the application
could not be set up, Twitch or the gateway is temporarily unavailable). `resumable` is currently always `false`. The
connection stays open and the 30 seconds for IDENTIFY start again – wait 1–5 seconds and send a fresh IDENTIFY.

## Close codes

| Code | Name                  | Session       | What to do              | Description                                                                |
|------|-----------------------|---------------|-------------------------|----------------------------------------------------------------------------|
| 4000 | Unknown error         | resumable     | RESUME                  | Something went wrong, or your client reads too slowly (below)              |
| 4001 | Unknown opcode        | resumable     | RESUME                  | You sent an invalid opcode                                                 |
| 4002 | Decode error          | resumable     | RESUME                  | Invalid JSON or payload shape                                              |
| 4003 | Not authenticated     | –             | IDENTIFY/RESUME in time | No IDENTIFY/RESUME within 30 seconds                                       |
| 4004 | Authentication failed | unchanged     | fix the credentials     | Invalid `clientId`, `clientSecret` or `botUserId`                          |
| 4005 | Already authenticated | resumable     | RESUME                  | IDENTIFY/RESUME sent twice or while one is still in progress               |
| 4006 | Invalid seq           | ends          | IDENTIFY                | `seq` of RESUME is higher than the session's sequence                      |
| 4007 | Rate limited          | resumable / – | send less / back off    | More than 120 payloads per minute (default), or a connection limit (below) |
| 4008 | Heartbeat timeout     | resumable     | RESUME                  | No HEARTBEAT within 1.5 × `heartbeatInterval`                              |
| 4009 | Invalid API version   | –             | fix `v`                 | Unsupported `v` query parameter                                            |
| 4010 | Invalid events        | –             | fix the list            | Invalid name in `events` or `subscriptionTypes`                            |
| 4011 | Session replaced      | moved         | don't reconnect         | The session was resumed on another connection                              |
| 4012 | Reconnect requested   | resumable     | RESUME                  | Sent after RECONNECT, e.g. to renew the app access token                   |
| 4013 | Invalid shard         | –             | fix `shard`             | `shard` isn't `[id, count]` with `0 ≤ id < count ≤ 256`                    |
| 1012 | Service restart       | resumable     | RESUME                  | The gateway restarts (sent after RECONNECT)                                |

**Reading too slowly:** the server buffers frames your client hasn't read yet. If it falls behind by more than half
the replay buffer (250 events by default), the server closes the connection with `4000` ("Client too slow, RESUME")
while the gap still fits into the replay buffer. Reconnect and RESUME with the last `s` you received – you get every
missed event. If you resume too late and the gap no longer fits, you receive INVALID_SESSION and IDENTIFY again.

**Connection limits:** `4007` right after connecting – before HELLO – means the server rejected the connection
itself. The reason says why: `Too many connections from your address`, `Too many connections, try again later` (the
gateway is full) or `Too many failed authentication attempts, try again later` (too many IDENTIFY/RESUME with a wrong
`clientSecret` or unknown `botUserId` from your address; the block lasts up to 10 minutes by default). Reconnect with
an exponential backoff (e.g. 1 s, 2 s, 4 s … up to a few minutes) instead of right away – every immediate retry is
rejected again. A `4007` for sending too many payloads keeps your session: reconnect and RESUME.

"–" means the connection had no session yet. If you close the connection yourself with `1000` or `1001`, the session
ends – use any other code (e.g. `4000`) if you want to RESUME afterward.

## Listing subscriptions (HTTP)

Which subscriptions does the gateway hold for your application right now? Ask the HTTP server (the host of the
webhook, e.g. `https://api.example.com`) with your client id and secret as Basic authentication:

```bash
curl -u "<client id>:<client secret>" "https://api.example.com/twitch/subscriptions?user_id=111,222&type=stream.online"
```

| Query parameter | Description                                                                     |
|-----------------|---------------------------------------------------------------------------------|
| `user_id`       | Only subscriptions of these users (in any condition field, e.g. as broadcaster) |
| `type`          | Only these EventSub types, e.g. `channel.chat.message`                          |
| `status`        | Only these statuses, e.g. `enabled` or `authorization_revoked`                  |

Every filter takes up to 10 values, repeated (`?type=stream.online&type=stream.offline`) or comma separated
(`?type=stream.online,stream.offline`): a subscription matches if it has **one** of the values. Filters can be
combined: a subscription has to match **every** filter you give – `?user_id=111,222&type=stream.online` lists the
`stream.online` subscriptions of both users. Without a filter you get every subscription, and a subscription that
matches several values (e.g. a chat subscription with the broadcaster and your bot in `user_id`) is listed once.

Twitch itself filters by one value per request, so the gateway asks Twitch once per value of the first filter you
give (in the order `user_id`, `type`, `status`) and checks the others itself – the example above costs two requests.

```json
{
  "conduitId": "…",
  "total": 42,
  "totalCost": 0,
  "maxTotalCost": 10000,
  "subscriptions": [
    {
      "id": "f1c2a387-…",
      "type": "channel.chat.message",
      "version": "1",
      "status": "enabled",
      "condition": {
          "broadcaster_user_id": "111",
          "user_id": "999"
      },
      "cost": 0,
      "createdAt": "2026-11-15T18:21:00.000Z",
      "requested": false
    }
  ]
}
```

`subscriptions` contains only the subscriptions on the gateway's conduit – also disabled ones, so `status` shows why
one stopped. `requested` marks the ones you created yourself (see below). `total`, `totalCost` and `maxTotalCost` are
the counts of your whole application at Twitch.

| Status       | Meaning                                                                                                        |
|--------------|----------------------------------------------------------------------------------------------------------------|
| `200`        | The list above                                                                                                 |
| `400`        | More than 10 values for one filter, or Twitch rejected a filter value (`message` says why)                     |
| `401`        | Missing or invalid credentials                                                                                 |
| `404`        | Your application has no conduit yet (never identified, or [inactive](SETUP.md#inactive-apps)) – IDENTIFY first |
| `429`        | Too many failed authentications from your address (shared with IDENTIFY/RESUME)                                |
| `502`, `503` | Twitch couldn't be asked – try again later                                                                     |

## Subscribing to other channels (HTTP)

Some events need no authorization, so you can receive them for **any** channel – e.g. go-live notifications of
streamers who never authorized your application. Subscribe with the same Basic authentication:

```bash
curl -u "<client id>:<client secret>" -H "Content-Type: application/json" \
  -d '{"type": "stream.online", "condition": {"broadcaster_user_id": "111"}}' \
  https://api.example.com/twitch/subscriptions
```

| Type                         | Version | Condition                                                  |
|------------------------------|---------|------------------------------------------------------------|
| `stream.online`              | 1       | `broadcaster_user_id`                                      |
| `stream.offline`             | 1       | `broadcaster_user_id`                                      |
| `channel.update`             | 2       | `broadcaster_user_id`                                      |
| `channel.raid`               | 1       | `from_broadcaster_user_id` **or** `to_broadcaster_user_id` |
| `channel.shared_chat.begin`  | 1       | `broadcaster_user_id`                                      |
| `channel.shared_chat.update` | 1       | `broadcaster_user_id`                                      |
| `channel.shared_chat.end`    | 1       | `broadcaster_user_id`                                      |
| `user.update`                | 1       | `user_id`                                                  |

`version` is optional. The events arrive like every other one as DISPATCH (e.g. `STREAM_ONLINE`), on every session of
your application. The gateway remembers what you subscribed to and creates it again whenever it needs a new conduit.

| Status                   | Meaning                                                                                            |
|--------------------------|----------------------------------------------------------------------------------------------------|
| `201`                    | Subscribed – `subscription` has the same fields as in the list above                               |
| `200`                    | Already subscribed (`"created": false`) – e.g. because the broadcaster authorized your application |
| `400`                    | Not one of the types above, or a wrong condition (`message` says why)                              |
| `401`, `404`, `429`      | As for the list                                                                                    |
| `403`, `429` from Twitch | Twitch rejected it – e.g. your subscription limit is reached (`message` says why)                  |
| `502`                    | Twitch couldn't be asked – try again later                                                         |

These subscriptions **cost** 1 each against your application's limit at Twitch (`maxTotalCost`), unless the user
authorized your application. To unsubscribe, send the same body with `DELETE`:

```bash
curl -u "<client id>:<client secret>" -X DELETE -H "Content-Type: application/json" \
  -d '{"type": "stream.online", "condition": {"broadcaster_user_id": "111"}}' \
  https://api.example.com/twitch/subscriptions
```

`204` = done (if the broadcaster authorized your application and the type is in your `subscriptionTypes`, the gateway
keeps its `stream.online` – you'd get it anyway), `404` = you never subscribed to it this way. A subscription Twitch
revokes (e.g. because the user was deleted) arrives as `SUBSCRIPTION_REVOKED` and is forgotten – subscribe again if you
still need it.

## Example client

[`examples/eventsub-gateway-client.mjs`](../examples/eventsub-gateway-client.mjs) is a complete client without
dependencies: heartbeats with a check for a missing HEARTBEAT_ACK, automatic RESUME (also after RECONNECT and a gap in
`s`), reconnecting with backoff and the app access token from READY and RESUMED.
