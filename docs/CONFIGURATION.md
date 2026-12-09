# Configuration

The gateway is configured through environment variables. [`.env.example`](../.env.example) lists all of them
with comments – copy it to `.env`.

- **Where `.env` is read:** Bun loads it automatically from the working directory (`bun run dev`); `compose.yml` passes
  it to the container.
- **Empty values** count as unset, so the default applies.
- **Secrets from files** (e.g. Docker secrets): instead of `TWITCH_WEBHOOK_SECRET`, `REDIS_PASSWORD`,
  `HEALTH_PUSH_URL` or `METRICS_TOKEN`, set `<NAME>_FILE` to the path of a file that contains the value. Setting both
  is an error.
- **Invalid or missing values** stop the gateway on startup (exit code 1) with one message that lists every affected
  variable:
  ```
  missing required variables: TWITCH_WEBHOOK_CALLBACK_URL, TWITCH_WEBHOOK_SECRET (or TWITCH_WEBHOOK_SECRET_FILE)
  ```

## Variables

### Required

These have no default – the gateway doesn't start without them.

| Variable                           | Default | Description                                         |
|------------------------------------|---------|-----------------------------------------------------|
| `TWITCH_WEBHOOK_CALLBACK_URL`      | –       | Public HTTPS URL of `POST /twitch/webhook/callback` |
| `TWITCH_WEBHOOK_SECRET` / `…_FILE` | –       | HMAC secret for EventSub (10–100 characters)        |

### General

| Variable      | Default                  | Description                                       |
|---------------|--------------------------|---------------------------------------------------|
| `ENVIRONMENT` | `prod`                   | Name of the environment, shown on startup         |
| `TZ`          | system (`UTC` in Docker) | Time zone of log timestamps, e.g. `Europe/Berlin` |

### Redis connection

Requirements and key layout: [Redis](#redis).

| Variable                    | Default     | Description                                                                                                                                                 |
|-----------------------------|-------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `REDIS_HOST`                | `localhost` | Redis host                                                                                                                                                  |
| `REDIS_PORT`                | `6379`      | Redis port                                                                                                                                                  |
| `REDIS_USERNAME`            | –           | Redis ACL user                                                                                                                                              |
| `REDIS_PASSWORD` / `…_FILE` | –           | Redis password                                                                                                                                              |
| `REDIS_DB`                  | `0`         | Database number                                                                                                                                             |
| `REDIS_TLS`                 | `false`     | `true`: connect with TLS (`rediss://`), e.g. to a hosted Redis – the certificate is checked against the system's CA certificates                            |
| `REDIS_KEY_PREFIX`          | –           | Prefix of every key, e.g. `twive` or `twive:prod` (letters, digits, `_`, `.`, `-`; `:` between parts) – for a Redis database shared with other applications |

### HTTP server

Webhook callback, `/twitch/subscriptions`, `/health` and `/metrics`. With `compose.yml`, `SERVER_PORT` and
`GATEWAY_PORT` choose the ports on the host – inside the containers the gateway keeps `3000` and `3001` on `0.0.0.0`
for its load balancer, which also sets `TRUSTED_PROXIES` itself.

| Variable          | Default   | Description                                                                                                                                                                                    |
|-------------------|-----------|------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `SERVER_HOST`     | `0.0.0.0` | Bind address of the HTTP server (and of the gateway, see below)                                                                                                                                |
| `SERVER_PORT`     | `3000`    | HTTP port: webhook callback, `/twitch/subscriptions`, `/health`, `/metrics`                                                                                                                    |
| `TRUSTED_PROXIES` | none      | Reverse proxies whose `X-Forwarded-For` is trusted: IPs and CIDRs, comma separated (e.g. `127.0.0.1,::1`, `172.16.0.0/12`) – see [client addresses](SETUP.md#client-addresses-trusted_proxies) |

### WebSocket gateway

| Variable                     | Default       | Description                                                                                                  |
|------------------------------|---------------|--------------------------------------------------------------------------------------------------------------|
| `GATEWAY_HOST`               | `SERVER_HOST` | Bind address of the WebSocket gateway                                                                        |
| `GATEWAY_PORT`               | `3001`        | Port of the WebSocket gateway – put it behind your domain / reverse proxy (e.g. `wss://gateway.example.com`) |
| `GATEWAY_HEARTBEAT_INTERVAL` | `41250`       | Heartbeat interval in ms (≥ 5000)                                                                            |
| `GATEWAY_IDENTIFY_TIMEOUT`   | `30000`       | Time to IDENTIFY/RESUME after connecting in ms (≥ 1000)                                                      |
| `GATEWAY_RESUME_TIMEOUT`     | `120000`      | How long a disconnected session stays resumable in ms (0 = never)                                            |
| `GATEWAY_REPLAY_BUFFER_SIZE` | `500`         | Events kept per session for RESUME                                                                           |
| `GATEWAY_MAX_PAYLOAD_SIZE`   | `4096`        | Max size of a client message in bytes (≥ 512)                                                                |

### Limits

Explained in [connection limits](SETUP.md#connection-limits).

| Variable                          | Default  | Description                                                                                                                             |
|-----------------------------------|----------|-----------------------------------------------------------------------------------------------------------------------------------------|
| `GATEWAY_RATE_LIMIT_MAX_MESSAGES` | `120`    | Max client messages per window                                                                                                          |
| `GATEWAY_RATE_LIMIT_WINDOW_MS`    | `60000`  | Rate limit window in ms (≥ 1000)                                                                                                        |
| `GATEWAY_MAX_CONNECTIONS`         | `0`      | Max connections of this instance in total (0 = unlimited) – protects the process                                                        |
| `GATEWAY_MAX_CONNECTIONS_PER_IP`  | `100`    | Max simultaneous connections per client address, on every instance together (0 = unlimited)                                             |
| `GATEWAY_IPV6_PREFIX_LENGTH`      | `64`     | The per-address limits count IPv6 clients per prefix of this length (32–128, `128` = every address on its own); IPv4 always per address |
| `GATEWAY_AUTH_FAILURE_LIMIT`      | `10`     | Failed IDENTIFY/RESUME per client address and window on every instance together; then `4007` until the window ends (0 = off)            |
| `GATEWAY_AUTH_FAILURE_WINDOW_MS`  | `600000` | Window of `GATEWAY_AUTH_FAILURE_LIMIT` in ms (≥ 1000)                                                                                   |

### Inactive apps

Explained in [inactive apps](SETUP.md#inactive-apps).

| Variable                     | Default | Description                                                                                                                                                           |
|------------------------------|---------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `GATEWAY_INACTIVE_APP_DAYS`  | `30`    | Days without any connected client after which an app's conduit and with it all its subscriptions are deleted – the next IDENTIFY sets everything up again (0 = never) |
| `GATEWAY_APP_RETENTION_DAYS` | `180`   | Days without any connected client after which an app is removed from Redis completely, authorized users included (0 = never, otherwise ≥ `GATEWAY_INACTIVE_APP_DAYS`) |

### Twitch rate limit

Explained in [Twitch's rate limit](SETUP.md#twitchs-rate-limit).

| Variable                    | Default | Description                                                                                                                          |
|-----------------------------|---------|--------------------------------------------------------------------------------------------------------------------------------------|
| `TWITCH_RATE_LIMIT_RESERVE` | `100`   | Points of each app's request bucket that background work leaves to IDENTIFY, RESUME and `/twitch/subscriptions` (≥ 0, < 800 × share) |
| `TWITCH_RATE_LIMIT_SHARE`   | `1`     | Part of the bucket the gateway uses at all (> 0, ≤ 1) – `0.75` leaves 200 of the 800 points a minute to the developer's calls        |

### Monitoring

Explained in [monitoring](SETUP.md#10-monitoring).

| Variable                     | Default | Description                                                                                      |
|------------------------------|---------|--------------------------------------------------------------------------------------------------|
| `HEALTH_PUSH_URL` / `…_FILE` | –       | Push monitor URL the gateway calls while healthy (`http`/`https`); empty = off                   |
| `HEALTH_PUSH_INTERVAL`       | `60`    | Interval of the health push in seconds (≥ 10)                                                    |
| `METRICS_TOKEN` / `…_FILE`   | –       | Bearer token of `GET /metrics` (Prometheus, at least 16 characters); empty = the endpoint is off |

### Logging

| Variable     | Default  | Description                                                                                                                         |
|--------------|----------|-------------------------------------------------------------------------------------------------------------------------------------|
| `LOG_DEBUG`  | `false`  | Debug logs (`true`/`false`, `1`/`0`, `yes`/`no`, `on`/`off`)                                                                        |
| `LOG_FORMAT` | `pretty` | `pretty`: one colored line per event; `json`: one JSON object per line (time in UTC), for log collectors like Loki or Elasticsearch |

## Redis

The gateway uses Redis as its only datastore – applications with their tokens, users, public subscriptions and
subscription usage and request bucket at Twitch, sessions and connections, the running instances and their locks.

- Use Redis ≥ 7.2 **with persistence** (AOF: `appendonly yes`, `appendfsync everysec`). Without it a Redis restart
  forgets every application: each app gets a new conduit on its next IDENTIFY, and the gateway takes the users and
  public subscriptions over from the old one before deleting it. The Redis in `compose.yml` has AOF enabled.
- If the Redis is shared, give the gateway its own database number (`REDIS_DB`) or a `REDIS_KEY_PREFIX` – with
  `twive` every key below starts with `twive:` (`twive:app:<clientId>` and so on). Changing the prefix (or the
  database) later starts from an empty state: the old keys stay where they are.
- Any number of gateway instances may share one Redis database – they are one gateway: the same `REDIS_*` and
  `REDIS_KEY_PREFIX`, the same `TWITCH_WEBHOOK_SECRET` and `TWITCH_WEBHOOK_CALLBACK_URL`. See
  [Several instances](SETUP.md#several-instances). The instances talk to each other over Redis Pub/Sub, which ignores
  the database number; every instance has its own channel, so several gateways on one Redis stay apart.
- Every instance opens two connections: one for commands and Lua scripts, one for Pub/Sub. A Redis user with ACLs
  needs the Pub/Sub commands (`+@pubsub`) and the channels `&instance:*` (with a key prefix `&<prefix>:instance:*`)
  next to its keys.

### Keys

Every key is `<entity>:<id>` for a record and `<entity>:<id>:<part>` for what belongs to it – in a Redis browser
(e.g. RedisInsight) every `:` part is a folder, so everything of an application is under `app:<clientId>`. The plural
keys (`apps`, `instances`, `app:<clientId>:sessions`) are SETs that list the records; the gateway never scans Redis.
JSON values are readable as they are.

| Key                                         | Type    | TTL                     | Holds                                                                  |
|---------------------------------------------|---------|-------------------------|------------------------------------------------------------------------|
| `meta:protocol`                             | string  | –                       | Cluster protocol the data was written with – another one doesn't start |
| `instances`                                 | set     | –                       | Instance ids that announced themselves (gone ones until cleaned up)    |
| `instance:<instanceId>`                     | JSON    | 15 s, renewed           | Sign of life of a running instance (start time, cluster protocol)      |
| `instance:<instanceId>:connections`         | hash    | –                       | The instance's share of the connections per address                    |
| `instance:<instanceId>:inbox`               | channel | –                       | Pub/Sub channel of the instance – not a key, nothing is stored         |
| `lock:<name>`                               | string  | 30 s, renewed           | Holder of a lock, e.g. `lock:app:<clientId>:setup`, `lock:job:cleanup` |
| `apps`                                      | set     | –                       | Client ids of all applications                                         |
| `app:<clientId>`                            | JSON    | –                       | Application: bot user, subscription types, conduit, flags              |
| `app:<clientId>:token`                      | JSON    | token lifetime          | App access token and a hash of the client secret                       |
| `app:<clientId>:users`                      | set     | –                       | Users who authorized the application                                   |
| `app:<clientId>:revocation:<userId>`        | string  | 1 h                     | When a user revoked the application                                    |
| `app:<clientId>:subscriptions`              | hash    | –                       | Public subscriptions the application requested                         |
| `app:<clientId>:usage`                      | JSON    | 2 h, renewed hourly     | Subscription usage at Twitch and its limit level                       |
| `app:<clientId>:rate-limit`                 | hash    | 10 min, renewed         | Twitch's request bucket of the app: points left, when, bucket size     |
| `app:<clientId>:sessions`                   | set     | –                       | Session ids of the application                                         |
| `app:<clientId>:session:<sessionId>`        | JSON    | resume timeout, renewed | Session: events, connection, instance                                  |
| `app:<clientId>:session:<sessionId>:seq`    | string  | resume timeout, renewed | Last sequence number of the session                                    |
| `app:<clientId>:session:<sessionId>:buffer` | list    | resume timeout, renewed | Replay buffer of the session                                           |
| `app:<clientId>:connection:<connectionId>`  | JSON    | 2 heartbeats, renewed   | Identified connection, last heartbeat                                  |
| `pending-connection:<connectionId>`         | JSON    | identify timeout        | Connection before IDENTIFY or RESUME                                   |
| `address:<address>:connections`             | string  | –                       | Open connections of a client address on every instance together        |
| `address:<address>:auth-failures`           | string  | the window              | Failed IDENTIFY/RESUME of a client address                             |
| `eventsub:message:<messageId>`              | string  | 10 min                  | Webhook message already delivered – a retry of it is dropped           |

`<address>` is an IPv4 address or an IPv6 prefix with `-` instead of `:` (`2001-db8-1-2--/64`), so it stays one part.
