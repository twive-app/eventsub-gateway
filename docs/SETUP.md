# Setup guide

Run your own EventSub Gateway – from an empty server to the first event in a client. For the protocol your apps
speak, see [`GATEWAY.md`](GATEWAY.md); every variable is listed in [`CONFIGURATION.md`](CONFIGURATION.md).

- [1. Overview](#1-overview)
- [2. Requirements](#2-requirements)
- [3. Webhook secret](#3-webhook-secret)
- [4. Start with Docker Compose](#4-start-with-docker-compose)
- [5. Reverse proxy and TLS](#5-reverse-proxy-and-tls)
  - [Several instances](#several-instances)
- [6. Check that everything works](#6-check-that-everything-works)
- [7. Connect an app](#7-connect-an-app)
- [8. Without Docker](#8-without-docker)
- [9. Updating](#9-updating)
- [10. Monitoring](#10-monitoring)
- [11. Troubleshooting](#11-troubleshooting)
- [12. Pelican Panel](#12-pelican-panel)

## 1. Overview

Twitch delivers EventSub events of every connected app to the gateway's webhook (through one conduit per app). The
gateway verifies them and forwards them over a WebSocket to the app's clients – the apps need no public endpoint of
their own.

The gateway listens on two ports:

| Port           | Default | Serves                                                                                                                                                                                  | Public?                                                                 |
|----------------|---------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|-------------------------------------------------------------------------|
| `SERVER_PORT`  | `3000`  | `POST /twitch/webhook/callback` (Twitch), `/twitch/subscriptions` (your apps, see [`GATEWAY.md`](GATEWAY.md#listing-subscriptions-http)), `GET /health` and `GET /metrics` (monitoring) | the webhook: **yes, via HTTPS on port 443** – Twitch calls nothing else |
| `GATEWAY_PORT` | `3001`  | the WebSocket gateway for your apps' clients                                                                                                                                            | **yes**, as `wss://` through your reverse proxy                         |

Neither port should be reachable directly from the internet – put both behind a reverse proxy that terminates TLS.
Redis is never public.

**One instance or several:** one instance is enough for most setups and is what `compose.yml` starts by default.
Several instances on the same Redis act as one gateway – for more connections, or for updates and crashes without a
gap. Where the setup differs, this guide says so under **One instance** and **Several instances**; how the instances
work together is described in [several instances](#several-instances).

## 2. Requirements

- A server with **Docker** and Docker Compose v2 – or Linux (x64 or arm64, glibc) for the
  [standalone executable](#8-without-docker).
- A **domain** (or two subdomains) pointing to the server, and a reverse proxy with TLS – e.g. Caddy, Nginx or Nginx
  Proxy Manager. Only trying it, or developing an app? On [your own computer](#on-your-own-computer) a tunnel replaces
  the server, the domain and the proxy.
- **Redis ≥ 7.2 with persistence (AOF)** – the only datastore. `compose.yml` brings one along. Without persistence a
  Redis restart forgets every app: each app gets a new conduit on its next IDENTIFY, which takes the users over from
  the old one.
- **No Twitch application of your own.** Every app that connects brings its own client id and secret; the gateway
  creates the conduit and the subscriptions with them.

## 3. Webhook secret

Twitch signs every webhook with a secret (HMAC-SHA256), the gateway rejects every message whose signature doesn't
match. Generate one (10–100 characters):

```bash
openssl rand -hex 32
```

and set it as `TWITCH_WEBHOOK_SECRET` (or put it into a file and set `TWITCH_WEBHOOK_SECRET_FILE`).

**Changing it later:** Twitch keeps signing with the secret stored in each app's conduit shard. The gateway writes the
shard (callback URL + secret) on the **first IDENTIFY of each app after the gateway started** – a RESUME does not.
Until an app identifies again after the restart, its events are signed with the old secret and rejected (`403`).
So change the secret only together with a restart after which your apps' clients IDENTIFY (not just RESUME).

## 4. Start with Docker Compose

```bash
mkdir eventsub-gateway && cd eventsub-gateway
curl -fsSLO https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/compose.yml
curl -fsSLO https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/Caddyfile
curl -fsSL https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/.env.example -o .env
```

Fill in the `REQUIRED` block of `.env`:

```dotenv
TWITCH_WEBHOOK_CALLBACK_URL=https://api.example.com/twitch/webhook/callback
TWITCH_WEBHOOK_SECRET=<output of openssl rand -hex 32>
```

`TWITCH_WEBHOOK_CALLBACK_URL` is the public HTTPS URL of `POST /twitch/webhook/callback` – see
[section 5](#5-reverse-proxy-and-tls). Everything else has defaults (see `.env.example`). Then:

```bash
docker compose up -d
docker compose logs -f eventsub-gateway     # "Gateway is now running!"
docker compose ps                           # eventsub-gateway: healthy
```

`compose.yml` puts a small load balancer in front of the gateway (Caddy, the `loadbalancer` service, configured in
the `Caddyfile`):

- **One instance** (default, `instances: 1` at the top of `compose.yml`): the load balancer only forwards.
- **Several instances:** raise `instances` – the load balancer spreads the clients over them, see
  [several instances](#several-instances).

The load balancer publishes `3000` and `3001` only on `127.0.0.1` – for a reverse proxy on the same host. Docker
bypasses host firewalls like ufw, so ports published on all interfaces would be reachable from the internet. Remove the
`127.0.0.1:` in the `ports` of the `loadbalancer` service only if there is no proxy, or it runs on another host. Other
ports on the host: set `SERVER_PORT` and `GATEWAY_PORT` in `.env` – with `compose.yml` they only choose the published
ports, inside the containers the gateway keeps `3000` and `3001`.

The bundled Redis has no password and is only reachable inside the compose network – leave `REDIS_USERNAME` and
`REDIS_PASSWORD` in `.env` empty. To use your own Redis instead, set `REDIS_HOST` (and if needed `REDIS_PORT`,
`REDIS_DB`, `REDIS_USERNAME`, `REDIS_PASSWORD`, `REDIS_TLS` for a hosted Redis that requires TLS) in `.env` –
`compose.yml` picks it up automatically, and the start log shows which Redis is used (`REDIS | Connected` with host,
port, database and TLS). The bundled Redis then keeps running unused; delete the `redis`
service and the `depends_on` of the gateway in `compose.yml` if you don't want it.

**"WARNING Memory overcommit must be enabled!"** in the Redis log: Redis saves in the background by forking; with
overcommit disabled, that fork can fail when memory is tight, and the background save (and with it persistence) fails.
Enable it **on the host** – a container can't change this kernel setting, so it can't go into `compose.yml`:

```bash
sudo sysctl vm.overcommit_memory=1                                      # now
echo "vm.overcommit_memory = 1" | sudo tee /etc/sysctl.d/99-redis.conf  # after every reboot
```

### On your own computer

To develop an app against the gateway, run it on your computer with the same `compose.yml` – no server, no domain, no
reverse proxy:

1. Twitch delivers webhooks only to a public HTTPS URL on port 443, so expose `SERVER_PORT` with a tunnel, e.g.
   [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)
   or [ngrok](https://ngrok.com). Start it first – Twitch verifies the callback as soon as the gateway sets up a
   conduit:
   ```bash
   cloudflared tunnel --url http://localhost:3000     # or: ngrok http 3000
   ```
2. In `.env`, set `TWITCH_WEBHOOK_CALLBACK_URL=https://<your tunnel>/twitch/webhook/callback` and a
   `TWITCH_WEBHOOK_SECRET` as above.
3. `docker compose up -d` – the ports are already published on `127.0.0.1` only.
4. Your app connects to `ws://localhost:3001`; `/health` and `/twitch/subscriptions` are on `http://localhost:3000`
   (or the ports set as `GATEWAY_PORT` and `SERVER_PORT` in `.env`).
   The checks in [section 6](#6-check-that-everything-works) work the same with these URLs – the Twitch CLI even
   without a tunnel, as it sends its test events straight to the URL you give it.

Does your tunnel get a new URL on every start (like the cloudflared quick tunnel)? Put the new one in `.env` and
recreate the gateway with `docker compose up -d --force-recreate eventsub-gateway`. The gateway points each app's
conduit to the new URL on its next IDENTIFY, or at the latest with the conduit check within 5 minutes.

To run the gateway from source instead (`bun run dev`), see the
[Contributing Guide](../.github/CONTRIBUTING.md#set-up-the-project).

## 5. Reverse proxy and TLS

Two layouts work:

- **Two subdomains:** `api.example.com` → `SERVER_PORT` (webhook, `/twitch/subscriptions`, `/health`, `/metrics`) and
  `gateway.example.com` → `GATEWAY_PORT`. Clients connect to `wss://gateway.example.com/?v=1`.
- **One domain:** `/twitch/*`, `/health` and `/metrics` → `SERVER_PORT`, everything else → `GATEWAY_PORT`. The
  WebSocket server accepts the upgrade on any path, so clients connect to `wss://example.com/?v=1`.

The proxy must pass the WebSocket upgrade and keep idle WebSocket connections open longer than the heartbeat interval
(`GATEWAY_HEARTBEAT_INTERVAL`, 41.25 s by default) – 120 s is a safe read timeout.

**Caddy** (TLS and WebSocket upgrades are automatic, no idle timeout by default):

```caddyfile
api.example.com {
    reverse_proxy 127.0.0.1:3000
}

gateway.example.com {
    reverse_proxy 127.0.0.1:3001
}
```

One domain instead:

```caddyfile
example.com {
    @http path /twitch/* /health /metrics
    handle @http {
        reverse_proxy 127.0.0.1:3000
    }
    handle {
        reverse_proxy 127.0.0.1:3001
    }
}
```

**Nginx** (certificates e.g. from certbot):

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name api.example.com;
    ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}

server {
    listen 443 ssl;
    server_name gateway.example.com;
    ssl_certificate     /etc/letsencrypt/live/gateway.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gateway.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
```

**Nginx Proxy Manager:** one proxy host per subdomain; enable **"Websockets Support"** on the gateway host.

### Client addresses (`TRUSTED_PROXIES`)

The gateway uses the client's address for its logs and its per-address limits. Behind a proxy, every request comes
from the proxy – the real address is in `X-Forwarded-For`, which any client can also send itself. The gateway
therefore only reads it when the request comes from an address in `TRUSTED_PROXIES` (IPs and CIDRs, IPv4 and IPv6,
comma separated). It reads the header from the right and takes the first address that isn't a trusted proxy itself.
Without `TRUSTED_PROXIES`, `X-Forwarded-For` is ignored and every client of the proxy shares the proxy's address – and
with it the limits below.

**With `compose.yml` there is nothing to set:** the gateway trusts its load balancer (`TRUSTED_PROXIES` in
`compose.yml`, a value in `.env` doesn't apply), and the load balancer keeps the `X-Forwarded-For` of every proxy
that reaches it from a private address – a proxy on the host (via the Docker bridge), in another container or in your
LAN. Only a proxy that connects from a public address (e.g. a CDN straight to the published ports) has to be added to
`trusted_proxies` in the `Caddyfile`.

Without Docker, it depends on how the proxy reaches the gateway:

| Setup                                     | The gateway sees       | `TRUSTED_PROXIES`           |
|-------------------------------------------|------------------------|-----------------------------|
| Proxy on the same host                    | `127.0.0.1` / `::1`    | `127.0.0.1,::1`             |
| Proxy or load balancer on another machine | that machine's address | its address (or its subnet) |

To check it, start with `LOG_DEBUG=true` and open `https://api.example.com/health` – the log shows
`GET /health  ip=<address>`. Once the address is passed on, it shows `ip=<your address> via=<proxy>`.

Only trust addresses that nobody but your proxy can connect from. The examples above set `X-Forwarded-For` correctly:
nginx appends the client's address (`$proxy_add_x_forwarded_for`), Caddy sets it by default.

### Connection limits

The gateway protects itself – and Twitch, which throttles the server's IP for **every** app when it gets too many
token requests – with limits per client address:

- **`GATEWAY_MAX_CONNECTIONS_PER_IP`** (default `100`) simultaneous connections; further ones are closed with `4007`.
  Raise it if many clients run behind one address – e.g. a bot with many shards on one server, or several apps
  behind a NAT. `GATEWAY_MAX_CONNECTIONS` (default unlimited) caps all connections of the gateway process together.
- **`GATEWAY_AUTH_FAILURE_LIMIT`** (default `10`) failed IDENTIFY/RESUME (wrong client secret, unknown `botUserId`)
  within `GATEWAY_AUTH_FAILURE_WINDOW_MS` (default 10 minutes). After that, every connection from the address is
  closed with `4007` until the window ends; the log shows one warning per address and window. A secret Twitch
  rejected is also refused for 60 seconds without asking Twitch again.

IPv4 counts per address, IPv6 per /64 – one host usually owns a whole /64 and could otherwise use a fresh address
for every attempt. Change `GATEWAY_IPV6_PREFIX_LENGTH` if your clients share a /64 but are different hosts (e.g.
several apps on one IPv6 network: a longer prefix such as `128` counts every address on its own), or if attackers
get larger networks (a shorter prefix such as `56` or `48`).

Without a correct `TRUSTED_PROXIES` all clients behind your proxy count as one address, so a single misconfigured app
could lock out every other one.

**Several instances:** the limits per address (`GATEWAY_MAX_CONNECTIONS_PER_IP`, `GATEWAY_AUTH_FAILURE_LIMIT`) count
on all instances together, in Redis – while Redis is unreachable, each instance counts on its own.
`GATEWAY_MAX_CONNECTIONS` protects the process and stays per instance.

### Several instances

Any number of gateway instances can run side by side – on one host or several – as one gateway. Give all of them the
same Redis database (`REDIS_*`, `REDIS_KEY_PREFIX`), the same `TWITCH_WEBHOOK_SECRET` and the same
`TWITCH_WEBHOOK_CALLBACK_URL`, and put them behind one load balancer (or your reverse proxy with several upstreams)
for both ports. No sticky sessions are needed:

- **Clients** may connect to any instance and RESUME on any other – sessions, sequence numbers and replay buffers
  live in Redis. A session that moves to another connection closes the old one with `4011`, wherever it is.
- **Twitch's webhooks** may reach any instance. The instance that receives an event hands it to the instances that
  hold the app's connections (Redis Pub/Sub); if such a message gets lost, the client gets the event from the replay
  buffer with its next heartbeat at the latest.
- **Background work** – the conduit check, the inactivity cleanup, setting up an app, one user's subscriptions – runs
  on one instance at a time (locks in Redis). Token renewal (`RECONNECT`) runs on every instance for its own clients.
- **Twitch's rate limit:** the instances share one request bucket per app in Redis, so together they never send more
  than Twitch allows – see [Twitch's rate limit](#twitchs-rate-limit).
- **Versions:** all instances must speak the same cluster protocol – a new one checks the running ones on start and
  stops if one differs (see [updating](#9-updating)).
- **A crashed instance:** within about 30 seconds its sessions become resumable and its connections stop counting
  against `GATEWAY_MAX_CONNECTIONS_PER_IP`; its clients reconnect to the others.
- **Monitoring:** every instance answers `GET /health` and `GET /metrics` for itself – watch each one on its own,
  not through the load balancer. See [monitoring](#10-monitoring).

Where the instances run decides how you start them and what balances the load:

**With `compose.yml`** the load balancer is already there. Set `instances` at the top of `compose.yml` and run
`docker compose up -d` – or try it with `docker compose up -d --scale eventsub-gateway=3`, which lasts until the next
`docker compose up -d`. The load balancer looks up the containers every 5 seconds and sends a new WebSocket to the
instance with the fewest open ones; existing connections stay where they are, so after scaling up the new instances
fill with new connections only.

**Without Docker** every instance is a systemd service of its own with its own ports – see
[several instances without Docker](#several-instances-without-docker). Your reverse proxy balances them.

**In the Pelican Panel** every instance is a server of its own, behind your reverse proxy – see
[several instances in the panel](#several-instances-in-the-panel).

## 6. Check that everything works

**Health:**

```bash
curl https://api.example.com/health
# {"status":"ok", …, "checks":{"redis":{"ok":true,"latencyMs":0.4},"gateway":{"ok":true}}, …}
```

**A client:** with a checkout of this repository and [Bun](https://bun.com) (or Node.js ≥ 22), connect the example
client with the credentials of any Twitch app (from the [Twitch Developer Console](https://dev.twitch.tv/console/apps)):

```bash
GATEWAY_URL=wss://gateway.example.com \
TWITCH_CLIENT_ID=<client id> \
TWITCH_CLIENT_SECRET=<client secret> \
TWITCH_BOT_USER_ID=<optional: user id of your bot> \
SUBSCRIPTION_TYPES=<optional: e.g. stream.online,channel.chat.message> \
EVENTS=<optional: e.g. stream.online> \
bun examples/eventsub-gateway-client.mjs
# READY – session 2b6c3e64-…, 0 authorized user(s)
```

**A webhook** with the [Twitch CLI](https://dev.twitch.tv/docs/cli/), signed with your secret. The callback URL needs
`?client_id=` with the client id of a connected app – that's how the gateway knows which app an event belongs to (the
real conduit shards are set up exactly like that). Events without it, or for an app without sessions, reach no client.

```bash
# the gateway answers the subscription challenge
twitch event verify-subscription stream.online \
  -F "https://api.example.com/twitch/webhook/callback?client_id=<client id>" -s "<TWITCH_WEBHOOK_SECRET>"

# a test event – the example client prints "#1 STREAM_ONLINE"
twitch event trigger stream.online -t <any user id> \
  -F "https://api.example.com/twitch/webhook/callback?client_id=<client id>" -s "<TWITCH_WEBHOOK_SECRET>"
```

## 7. Connect an app

For app developers, in short:

1. Connect to `wss://gateway.example.com/?v=1` and send IDENTIFY with the client id and secret of your
   Twitch app, optionally `botUserId` (needed for chat events via `channel:bot`), `subscriptionTypes` (only these
   types are subscribed for your users) and an `events` filter (only these reach this session).
2. Users authorize your app as usual via OAuth with the scopes you need. The gateway receives the
   `user.authorization.grant` and subscribes to every event those scopes allow (or your `subscriptionTypes`) – nothing
   else to do.
3. Events arrive as DISPATCH; after a disconnect, RESUME replays what was missed.

The gateway only learns about users through `user.authorization.grant`: users who authorized your app **before** it
first connected to the gateway have to authorize it again. Everything about the protocol is in
[`GATEWAY.md`](GATEWAY.md).

### Inactive apps

Apps that no client uses anymore are cleaned up in two steps (checked hourly; a connection that stays open counts as
use, however long it lasts):

1. **After `GATEWAY_INACTIVE_APP_DAYS` (default 30):** the gateway deletes the app's conduit at Twitch, and with it
   all its subscriptions – Twitch stops sending its events. The authorized users are kept, so the next IDENTIFY
   creates a new conduit and subscribes to everything again. Only users who authorize the app **while** it is
   inactive are missed (there is no `user.authorization.grant` without a conduit) – they have to authorize it again.
2. **After `GATEWAY_APP_RETENTION_DAYS` (default 180):** the app is removed from Redis completely – record, token,
   authorized users and the subscriptions it requested for other channels. A later IDENTIFY starts from scratch, and
   **all** its users have to authorize it again.

The gateway needs a valid app access token to delete a conduit. If it has none, it refuses the app's webhooks (`410`)
instead; Twitch then disables the conduit's shard and deletes the conduit itself after 72 hours. `0` turns either
step off.

### Twitch's rate limit

Twitch gives every app a bucket of **800 points** for Helix calls with its app access token, refilled evenly over a
minute – about one point every 75 ms; a call costs 1 point. The bucket belongs to the client id, so every gateway
instance **and the developer** take from the same one: READY hands the app the same token for its own Helix calls.
An empty bucket answers `429` until it refills.

The gateway paces itself instead of running into it:

- **One bucket per app in Redis**, counted on Redis's clock and shared by every instance. Before every Helix call the
  gateway takes the points – or waits until there are enough. After every response it lowers the bucket to Twitch's
  `Ratelimit-Remaining`, so the developer's own calls count too, and takes over another `Ratelimit-Limit` if Twitch
  reports one. While Redis is unreachable every instance counts on a bucket of its own.
- **Two priorities.** *Interactive* is what someone waits for: IDENTIFY and RESUME (bot check, conduit, authorization
  subscriptions) and `/twitch/subscriptions`. *Background* is everything else: subscribing a user on a grant, resyncs,
  restoring the users and public subscriptions on a new conduit, the reconcile after a bot or `subscriptionTypes`
  change, the conduit check, the limit check and the cleanup. Background work stops at
  **`TWITCH_RATE_LIMIT_RESERVE`** points (default `100`) – the rest is kept for interactive calls, so an IDENTIFY
  gets through while thousands of users are being subscribed.
- **Waiting, not failing.** Background work waits as long as it takes – the rate limit never causes
  `SUBSCRIPTION_FAILED`. A `429` that comes anyway (e.g. the developer used up the bucket) is waited out too; an
  interactive call gives up after 3 tries – the client gets `INVALID_SESSION` "try again later". On shutdown every
  wait ends at once.
- **`TWITCH_RATE_LIMIT_SHARE`** (default `1`) is the part of the bucket the gateway uses at all: `0.75` makes its
  bucket 600 points, refilled at 600 a minute, and keeps the other 200 free for the developer's own calls. The
  reserve counts within that part. Twitch has one bucket for all app access tokens of a client id – a second app
  token doesn't add points. Calls with a **user** access token count against a bucket per user instead, so large apps
  should make their own calls with user tokens where the endpoint allows it, and otherwise lower the share.

**Large apps take time.** Every user subscription is one call: 100,000 streamers × 5 types are 500,000 calls – at 800
a minute that is **more than 10 hours** (with the default reserve, background work gets the full refill but no
burst; with `TWITCH_RATE_LIMIT_SHARE=0.5` it is more than 20 hours). This applies whenever the gateway subscribes
everyone again: a new conduit (after a Redis loss, a conduit Twitch deleted, an app back from
[inactivity](#inactive-apps)) and a reconcile after a bot or `subscriptionTypes` change. New grants queue behind it.
An IDENTIFY that creates a new conduit restores every user before READY, so it waits that long as well; the log shows
`Twitch's request bucket is low, background work waits` once a minute per app while background work is held back.

## 8. Without Docker

Every [release](https://github.com/twive-app/eventsub-gateway/releases) has standalone executables for Linux (glibc):
`eventsub-gateway-linux-x64` and `eventsub-gateway-linux-arm64`, plus `checksum.txt`. They need no Bun
installation.

```bash
VERSION=v1.2.3   # the release you want
curl -fsSLO "https://github.com/twive-app/eventsub-gateway/releases/download/$VERSION/eventsub-gateway-linux-x64"
curl -fsSLO "https://github.com/twive-app/eventsub-gateway/releases/download/$VERSION/checksum.txt"
sha256sum --check --ignore-missing checksum.txt
sudo install -m 755 eventsub-gateway-linux-x64 /usr/local/bin/eventsub-gateway
eventsub-gateway --version
```

The checksum only shows that the download is complete. That the binary was built by our release workflow from the
tagged source is shown by its signed build provenance – with the [GitHub CLI](https://cli.github.com):
`gh attestation verify eventsub-gateway-linux-x64 --owner twive-app`. The same works for images:
`gh attestation verify oci://ghcr.io/twive-app/eventsub-gateway:v1.2.3 --owner twive-app`; every image also carries
an SBOM (`docker buildx imagetools inspect ghcr.io/twive-app/eventsub-gateway:v1.2.3 --format '{{json .SBOM}}'`).

Redis: e.g. the distribution's `redis-server` (≥ 7.2) with `appendonly yes` in its configuration. Then a system user,
the configuration (same variables as `.env.example`) and a systemd unit:

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin twive
sudo install -m 600 .env /etc/eventsub-gateway.env    # .env.example with the REQUIRED block filled in
```

`/etc/systemd/system/eventsub-gateway.service`:

```ini
[Unit]
Description=EventSub Gateway
After=network-online.target redis-server.service
Wants=network-online.target

[Service]
User=twive
Group=twive
EnvironmentFile=/etc/eventsub-gateway.env
ExecStart=/usr/local/bin/eventsub-gateway
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=15
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now eventsub-gateway
journalctl -u eventsub-gateway -f
```

### Several instances without Docker

On one host, every instance needs its own ports. A template unit runs them side by side: the shared configuration
stays in `/etc/eventsub-gateway.env`, each instance adds its ports in a file of its own (values there win).
`/etc/systemd/system/eventsub-gateway@.service` – the unit above with these lines changed:

```ini
[Unit]
Description=EventSub Gateway (instance %i)

[Service]
EnvironmentFile=/etc/eventsub-gateway.env
EnvironmentFile=/etc/eventsub-gateway-%i.env
```

```bash
printf 'SERVER_PORT=3000\nGATEWAY_PORT=3001\n' | sudo tee /etc/eventsub-gateway-1.env
printf 'SERVER_PORT=3002\nGATEWAY_PORT=3003\n' | sudo tee /etc/eventsub-gateway-2.env
sudo systemctl daemon-reload
sudo systemctl enable --now eventsub-gateway@1 eventsub-gateway@2
journalctl -u 'eventsub-gateway@*' -f
```

Put all ports behind your reverse proxy with several upstreams – the Caddy and Nginx examples in
[several instances in the panel](#several-instances-in-the-panel) work the same way. On several hosts, each one runs
the plain unit above; they share the Redis, which then has to be reachable from all of them (with a password, and TLS
outside a private network).

## 9. Updating

**One instance:**

```bash
docker compose pull eventsub-gateway
docker compose up -d eventsub-gateway
```

The old container gets SIGTERM: it sends RECONNECT to every client, keeps their sessions resumable in Redis and exits
within a few seconds. The clients connect to the new one, RESUME and get the events they missed – they are offline
for the few seconds in between. Without Docker: replace the executable and `sudo systemctl restart eventsub-gateway`.

**Several instances:** update them one after another – each one's clients RESUME on the others meanwhile, nothing is
missed. A stopping instance accepts no new connections, so the load balancer sends the reconnecting clients to the
other instances.

- **`compose.yml`:** `docker compose up -d` replaces all instances at once – like one instance. Without a gap, the
  [docker rollout](https://github.com/wowu/docker-rollout) plugin starts as many new instances as are running, waits
  until they are healthy and only then stops the old ones:
  ```bash
  docker compose pull eventsub-gateway
  docker rollout eventsub-gateway
  ```
- **Without Docker:** replace the executable, then `sudo systemctl restart eventsub-gateway@1`, wait until it is
  healthy, then the next one.
- **Pelican Panel:** restart the servers one after another.

That works as long as both versions share the same cluster protocol – the release notes say when a major version
raises it. Then stop every instance first and start the new ones after: an instance refuses to start next to one
with another cluster protocol (exit code 1, error `Another gateway version runs on this Redis database`) and Docker or
systemd keep restarting it until the old ones are gone. The data in Redis keeps the protocol it was written with, so
a version with another one doesn't start on it either (`The data in this Redis database is from another gateway
version`) – the release notes of such a version say how its data is migrated. A gateway version from before several
instances were supported can't be detected – stop it before the first new one starts.

To pin a version, use the image tag `vX.Y.Z` instead of `latest` (see [image tags](#image-tags)).

### Image tags

The image `ghcr.io/twive-app/eventsub-gateway` (`linux/amd64`, `linux/arm64`) contains nothing but the gateway compiled
into one executable on `gcr.io/distroless/cc-debian13:nonroot` – no shell, no package manager, runs as a non-root user.

| Image tag               | Contents                                                                                                  | Version (start log, `/health`) |
|-------------------------|-----------------------------------------------------------------------------------------------------------|--------------------------------|
| `latest`                | latest published, non-prerelease release; rebuilt weekly (base image)                                     | `1.2.3`                        |
| `v1.2.3`                | exactly this release (also prereleases like `v1.3.0-rc.1`), rebuilt weekly while it is the latest release | `1.2.3`                        |
| `alpha` / `beta` / `rc` | latest prerelease of that channel (e.g. `v1.3.0-beta.2`)                                                  | `1.3.0-beta.2`                 |
| `dev`                   | latest commit on `dev` (development, will break)                                                          | `1.2.3-dev.<commit>`           |

Local builds (`docker compose up --build`) report the version `0.0.0`. The version of an image:
`docker run --rm ghcr.io/twive-app/eventsub-gateway:latest --version`.

### Backups

Redis is the only place the gateway keeps its state. Losing it isn't fatal – on the next IDENTIFY every app gets a new
conduit and the gateway takes the users and public subscriptions over from the old one (see
[Configuration → Redis](CONFIGURATION.md#redis)) – but every session is gone: clients have to IDENTIFY again, and the
events in the replay buffers are lost. A backup avoids that.

With `compose.yml` the data is in the volume `redis-data` (`/data` in the `redis` container). A consistent snapshot,
taken while everything keeps running:

```bash
docker compose exec redis redis-cli BGSAVE        # writes /data/dump.rdb in the background
docker compose exec redis redis-cli LASTSAVE      # changes once the snapshot is written
docker compose cp redis:/data/dump.rdb "./redis-$(date +%F).rdb"
```

Restoring: with AOF enabled, Redis loads its AOF on startup, not `dump.rdb` – so load the snapshot with AOF off and
let Redis write a new AOF from it:

```bash
docker compose stop eventsub-gateway redis
docker compose run --rm --no-deps -v "$PWD/redis-2026-11-22.rdb:/restore.rdb:ro" redis \
  sh -c 'rm -rf /data/appendonlydir && cp /restore.rdb /data/dump.rdb'
docker compose run -d --rm --no-deps --name redis-restore redis redis-server --appendonly no
docker exec redis-restore redis-cli CONFIG SET appendonly yes    # writes the AOF from the loaded data
docker exec redis-restore redis-cli INFO persistence | grep aof_rewrite_in_progress   # wait for 0
docker stop redis-restore
docker compose up -d
```

Without Docker the same works with `redis-cli BGSAVE` and the directory from `redis-cli CONFIG GET dir`.

## 10. Monitoring

`GET /health` answers `200` with `"status": "ok"` when every check passes, otherwise `503` with `"status": "degraded"`.
The Redis check is a real `PING` (1 s timeout); the gateway check tells whether the WebSocket server is listening.

```json
{
  "status": "ok",
  "version": "1.2.3",
  "instanceId": "2b6c3e64-5f1d-4a0e-9c1b-7d3f2a8e4b10",
  "uptime": 123,
  "checks": {
    "redis": {
        "ok": true,
        "latencyMs": 2
    },
    "gateway": {
        "ok": true
    }
  },
  "gateway": {
      "connections": 3,
      "sessions": 5,
      "applications": 2,
      "applicationsNearLimit": 0,
      "applicationsRateLimited": 0
  }
}
```

**Subscription limit:** Twitch limits the subscriptions of every application by cost (`max_total_cost`).
Subscriptions for users who authorized the app cost nothing; the public ones an app requests over
`/twitch/subscriptions` cost 1 each, and subscriptions the application creates elsewhere with the same client id count
as well. The gateway reads the cost from every
subscription it creates and checks every app hourly (on one instance): from 80 % on it logs a warning, at 100 % an
error (new subscriptions then fail, see `SUBSCRIPTION_FAILED` in [`GATEWAY.md`](GATEWAY.md#subscription_failed)).
`applicationsNearLimit` counts the apps at 80 % or more – of the whole gateway, kept in Redis, `null` while Redis is
unreachable; it never makes the gateway unhealthy. `applicationsRateLimited` counts the apps whose
[request bucket](#twitchs-rate-limit) is below `TWITCH_RATE_LIMIT_RESERVE` right now – their background work waits;
also from Redis and only informational. `instanceId` is a random id every start of the gateway gets – the start log
shows it as well.

The gateway works with any uptime monitor – pull (`GET /health`) or push (`HEALTH_PUSH_URL`). With
[Uptime Kuma](https://github.com/louislam/uptime-kuma):

- **HTTP(s) – JSON Query:** URL `https://<host>/health`, JSON query `status`, expected value `ok`. A plain HTTP(s)
  monitor works as well – `503` counts as down.
- **Push:** create a Push monitor and set the URL it shows – completely, including `?status=up&msg=OK&ping=` – as
  `HEALTH_PUSH_URL`. Choose its heartbeat interval a bit larger than `HEALTH_PUSH_INTERVAL` (e.g. 70 s for the default
  60 s). While healthy the gateway reports `status=up` with the Redis latency as `ping`, while unhealthy `status=down`
  with the reason in `msg`.
- **WebSocket:** to watch the WebSocket port as well, add a TCP port monitor on `GATEWAY_PORT` or – if your Kuma
  version has it – a WebSocket monitor on `wss://<gateway-host>/?v=1`.

The same works with Healthchecks.io, Better Stack and similar services: a push URL without query parameters is only
called while the gateway is healthy, so a missing ping raises the alarm. The URL contains a token – the gateway logs
only its host; use `HEALTH_PUSH_URL_FILE` to keep it in a Docker secret.

The Docker image also has a `HEALTHCHECK` (`/app/gateway healthcheck` asks `GET /health`; `docker compose ps` shows
`healthy`).

**One instance:** everything above works through your reverse proxy – `https://<host>/health`, one push URL.

**Several instances:** each one answers `GET /health` and `GET /metrics` for itself (`instanceId` tells which), and
through a load balancer you only reach the one it picks. `gateway.connections` belongs to the instance that answers;
`sessions`, `applications`, `applicationsNearLimit` and `applicationsRateLimited` count the whole gateway, so every
instance reports the same.

- **`compose.yml`:** the instances have no ports of their own. `docker compose ps` shows the health of every container
  (a crashed one shows up as restarting), and Prometheus scrapes each one inside the compose network (below).
  `HEALTH_PUSH_URL` from `.env` applies to every instance, so the push only says that at least one instance runs – a
  stopped or unhealthy instance doesn't show up while another one still reports.
- **Without Docker and in the Pelican Panel:** every instance has its own ports – watch each one on its own address,
  and give each one its own push URL (in its own env file or server variables); then a stopped instance shows up at
  once.

### Prometheus

With `METRICS_TOKEN` set, `GET /metrics` serves the metrics in the Prometheus text format – only with
`Authorization: Bearer <METRICS_TOKEN>`, because the HTTP port is public for Twitch's webhook. Without a token the
endpoint is off (`404`).

```yaml
scrape_configs:
  - job_name: eventsub-gateway
    scheme: https
    metrics_path: /metrics
    authorization:
      credentials_file: /etc/prometheus/eventsub-gateway-token
    static_configs:
      - targets: ["api.example.com"]
```

**One instance:** the configuration above.

**Several instances without Docker or in the Pelican Panel:** one target per instance, on its own port (e.g.
`targets: ["10.0.0.5:3000", "10.0.0.5:3002"]` with `scheme: http` inside your network).

**Several instances with `compose.yml`:** scraped through the published port, every scrape reaches a different instance.
Run Prometheus in the compose network instead and let it look up the containers of the `eventsub-gateway` service –
Docker's DNS answers the service name with the address of every container, so a scaled-up instance is found on its own.
Put this into a folder of its own (another folder is another compose project) and join the network of the gateway,
`<project>_default` – the project is the folder that holds `compose.yml`, e.g. `eventsub-gateway_default`
(`docker network ls` lists it):

```yaml
# compose.yml of Prometheus – start it after the gateway: docker compose up -d
services:
  prometheus:
    image: prom/prometheus:latest   # pin a version
    restart: unless-stopped
    volumes:
      - ./prometheus.yml:/etc/prometheus/prometheus.yml:ro
      - ./metrics-token:/etc/prometheus/eventsub-gateway-token:ro   # METRICS_TOKEN of the gateway's .env
      - prometheus-data:/prometheus
    networks:
      - gateway

networks:
  gateway:
    name: eventsub-gateway_default   # <project>_default of the gateway
    external: true

volumes:
  prometheus-data:
```

```yaml
# prometheus.yml
scrape_configs:
  - job_name: eventsub-gateway
    metrics_path: /metrics
    authorization:
      credentials_file: /etc/prometheus/eventsub-gateway-token
    dns_sd_configs:
      - names: ["eventsub-gateway"]   # the service name in the gateway's compose.yml
        type: A
        port: 3000                    # SERVER_PORT inside the containers
```

Every instance becomes a target of its own (`instance` = container address:3000). `connections` and the counters
belong to each instance – add them up with `sum()`. `sessions`, `applications`, `applications_near_limit` and
`applications_rate_limited` count the whole gateway and are the same on every instance – take `max()`, a `sum()`
counts them once per instance.

Every metric starts with `eventsub_gateway_`. Gauges (read on every scrape, the same values as `GET /health`):

| Metric                      | Description                                                                                         |
|-----------------------------|-----------------------------------------------------------------------------------------------------|
| `info{version}`             | Always `1`, the version as label                                                                    |
| `up`, `check_up{check}`     | `1` while every check (or this one: `redis`, `gateway`) passes                                      |
| `redis_latency_seconds`     | Round trip of the Redis `PING`                                                                      |
| `uptime_seconds`            | Seconds since the start                                                                             |
| `connections`               | Open WebSocket connections of this instance                                                         |
| `sessions`, `applications`  | Sessions (connected or resumable) and applications with at least one – missing while Redis is down  |
| `applications_near_limit`   | Applications at 80 % or more of Twitch's subscription limit – missing while Redis is down           |
| `applications_rate_limited` | Apps whose Twitch request bucket is below `TWITCH_RATE_LIMIT_RESERVE` – missing while Redis is down |

Counters (since the start, `_total`):

| Metric                                                                                           | Description                                                                                             |
|--------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------|
| `webhook_messages_total{type,result}`                                                            | Webhook requests from Twitch: `accepted`, `duplicate`, `outdated`, `invalid_signature`, `no_conduit`, … |
| `events_dispatched_total{event}`                                                                 | Events dispatched to the sessions, e.g. `CHANNEL_CHEER`                                                 |
| `events_unrouted_total{event}`                                                                   | Events no session received – no session, or none whose `events` or [shard](GATEWAY.md#sharding) matches |
| `authentications_total{op,result}`                                                               | IDENTIFY/RESUME: `ok`, `invalid_credentials`, `twitch_unavailable`, `session_not_found`, …              |
| `connections_opened_total`, `connections_rejected_total{code}`, `connections_closed_total{code}` | WebSocket connections and their close codes                                                             |
| `twitch_requests_total{status}`                                                                  | Requests to the Twitch API: `ok`, the HTTP status of an error, or `error` (unreachable)                 |
| `twitch_rate_limit_waits_total`                                                                  | `429` from Twitch with an empty bucket, waited out                                                      |
| `twitch_rate_limit_throttled_total{priority}`                                                    | Helix calls that waited for the [request bucket](#twitchs-rate-limit): `interactive`, `background`      |
| `twitch_rate_limit_wait_seconds_total{priority}`                                                 | Seconds they waited                                                                                     |
| `subscriptions_created_total`, `subscriptions_failed_total{status}`                              | EventSub subscriptions the gateway created, and those Twitch refused                                    |

Worth an alert: `up == 0`, a rising `subscriptions_failed_total`, `applications_near_limit > 0`, and many
`webhook_messages_total{result="invalid_signature"}` (a changed `TWITCH_WEBHOOK_SECRET`). A rising
`twitch_rate_limit_waits_total` means something else spends the apps' request buckets (lower
`TWITCH_RATE_LIMIT_SHARE`); `twitch_rate_limit_wait_seconds_total{priority="interactive"}` growing means IDENTIFY
waits – raise `TWITCH_RATE_LIMIT_RESERVE`.

### JSON logs

`LOG_FORMAT=json` writes one JSON object per line – `time` (ISO 8601, UTC), `level`, `module`, `message`, `fields`
and for errors `error`, `location` and `stack` – with secrets redacted like in the normal format. The startup banner is
left out.

## 11. Troubleshooting

**The gateway doesn't start.** It exits with code 1 and one message naming every variable that is missing or invalid,
e.g. `missing required variables: TWITCH_WEBHOOK_CALLBACK_URL, TWITCH_WEBHOOK_SECRET (or TWITCH_WEBHOOK_SECRET_FILE)`.
Look at `docker compose logs eventsub-gateway`. With several instances, `Another gateway version runs on this Redis
database, stop it first` lists the running instances with another cluster protocol – stop them, see
[updating](#9-updating). `The data in this Redis database is from another gateway version` means the data was written
by a version with another cluster protocol – see the release notes of the version you started.

**Clients are closed with `4004`.** The reason says what's wrong: `Invalid clientId or clientSecret` – the app's client
id/secret from the Twitch Developer Console (not the webhook secret); `Invalid botUserId` – the user id doesn't exist.
If Twitch is unreachable, clients get INVALID_SESSION "Twitch is unavailable, try again later" instead.

**Clients are closed with `4007`.** The reason says which limit: `Too many connections from your address`,
`Too many connections, try again later` or `Too many failed authentication attempts, try again later` – see
[connection limits](#connection-limits). If all clients are affected at once, `TRUSTED_PROXIES` is probably missing
(the log shows the proxy's address for every connection).

**Events don't arrive.** Go through this list – the requests need an app access token:

```bash
TOKEN=$(curl -s -X POST https://id.twitch.tv/oauth2/token \
  -d "client_id=$CLIENT_ID&client_secret=$CLIENT_SECRET&grant_type=client_credentials" | jq -r .access_token)
H=(-H "Authorization: Bearer $TOKEN" -H "Client-Id: $CLIENT_ID")
```

1. **Subscription:** `curl "${H[@]}" "https://api.twitch.tv/helix/eventsub/subscriptions?user_id=<user id>"` – does it
   exist, is its `status` `enabled`, and is `transport.conduit_id` the conduit from READY (`application.conduitId`)?
2. **Shard:** `curl "${H[@]}" "https://api.twitch.tv/helix/eventsub/conduits/shards?conduit_id=<conduit id>"` – is it
   `enabled`, and is `transport.callback` your `TWITCH_WEBHOOK_CALLBACK_URL` with `?client_id=<client id>`? While a
   client of the app is connected, the gateway checks the shard every 5 minutes and writes a disabled one again (e.g.
   after the callback was unreachable): `Shard pointed to the webhook again, waiting for Twitch to verify it`, then
   `Shard verified by Twitch, delivers to the webhook again` on the next check. If Twitch can't verify it, the next
   check logs `Twitch can't verify the webhook` – a different `TWITCH_WEBHOOK_SECRET` or a callback Twitch can't reach.
3. **Webhook:** with `LOG_DEBUG=true` the gateway logs every notification it receives. `invalid signature` means a
   different secret (see [section 3](#3-webhook-secret)); messages older than 10 minutes and duplicates are dropped
   with a log line as well. Nothing at all: Twitch doesn't reach your callback – check DNS, TLS and the proxy.
4. **Filters:** a session that sent `events` in IDENTIFY only receives those events; an app that sent
   `subscriptionTypes` only gets those types subscribed for its users (`application.subscriptionTypes` in READY).
5. **Scopes:** has the user authorized your app with the scope the event needs?
   `curl "${H[@]}" "https://api.twitch.tv/helix/authorization/users?user_id=<user id>"` lists the granted scopes. Users
   who authorized the app before it connected to the gateway have to authorize again ([section 7](#7-connect-an-app)).

## 12. Pelican Panel

The gateway can run as a server in the [Pelican Panel](https://pelican.dev) with the egg
[`pelican/egg-eventsub-gateway.yaml`](../pelican/egg-eventsub-gateway.yaml). It uses the same Docker image
as above (*Stable* = `latest`, *Beta* = `beta`, *Development* = `dev`); the panel can update the egg itself from its
update URL.

1. **Import the egg:** *Admin* → *Eggs* → *Import* → *URL*
   `https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/pelican/egg-eventsub-gateway.yaml` (or
   upload the file).
2. **Redis:** the egg contains only the gateway. Run a Redis ≥ 7.2 **with persistence** (AOF) – e.g. as its own server
   with a Redis egg or outside the panel – and enter host, port, password and database in the server's variables. The
   gateway must be able to reach it from its container (with a Redis server in the same panel: the IP of its
   allocation, not `localhost`).
3. **Two allocations:** the **primary** allocation is the HTTP port (webhook callback, `/twitch/subscriptions`,
   `GET /health` – the gateway reads it as `SERVER_PORT`). Add a **second** allocation and enter its port as *WebSocket
   port* (`GATEWAY_PORT`).
4. **Webhook:** set *Webhook callback URL* and *Webhook secret* ([section 3](#3-webhook-secret)).
5. **Reverse proxy and TLS** in front of both allocations as in [section 5](#5-reverse-proxy-and-tls) – the panel
   publishes them as plain HTTP/WS. Set *Trusted proxies* to the address your proxy connects from
   ([client addresses](#client-addresses-trusted_proxies)).
6. **Start the server.** The console shows the log; the panel marks the server as running at
   `Gateway is now running!`. *Stop* sends SIGTERM: clients get RECONNECT and RESUME after the next start.

Optional: *Metrics token* turns on `GET /metrics` on the primary allocation ([Prometheus](#prometheus)); *Log format*
`json` is for log collectors – the panel console reads better with `pretty`.

The egg offers every other variable with its default as well ([configuration](CONFIGURATION.md)) – except the ones
the panel decides: `SERVER_PORT` (the primary allocation), `SERVER_HOST`/`GATEWAY_HOST` (the container listens on
all addresses), `TZ` (set by Wings) and the `…_FILE` variants.

Server users with access to the *Startup* tab can see the webhook secret, the Redis password and the metrics token –
only give access to people you trust with them.

### Several instances in the panel

A server in the panel is always one container, so [several instances](#several-instances) are several servers from
this egg – the load balancer is your reverse proxy outside the panel:

1. **Create the servers** from the egg, each with its own two allocations. Enter the same Redis (host, port, database,
   *Redis key prefix*), the same *Webhook callback URL* and the same *Webhook secret* in all of them. With Redis ACLs,
   the Redis user also needs `+@pubsub` and the channels `&instance:*` (with a key prefix `&<prefix>:instance:*`,
   see [Redis](CONFIGURATION.md#redis)).
2. **Put every allocation behind your reverse proxy** – one upstream per port, the new WebSocket to the server with
   the fewest connections. Caddy:
   ```caddyfile
   api.example.com {
       reverse_proxy 10.0.0.5:3000 10.0.0.5:3002 {
           lb_policy least_conn
           lb_try_duration 5s
       }
   }

   gateway.example.com {
       reverse_proxy 10.0.0.5:3001 10.0.0.5:3003 {
           lb_policy least_conn
           lb_try_duration 5s
       }
   }
   ```
   Nginx: an `upstream` per port with `least_conn`, the `server` blocks as in [section 5](#5-reverse-proxy-and-tls)
   with `proxy_pass http://eventsub_gateway;` (and `http://eventsub_api;` for the HTTP port):
   ```nginx
   upstream eventsub_api {
       least_conn;
       server 10.0.0.5:3000;
       server 10.0.0.5:3002;
   }

   upstream eventsub_gateway {
       least_conn;
       server 10.0.0.5:3001;
       server 10.0.0.5:3003;
   }
   ```
   A new server has to be added there by hand – the proxy can't find the panel's servers on its own.
3. **Trusted proxies** of every server: the address your proxy connects from, as for a single server.

Every server keeps its own ports, so monitor each one on its own: `GET /health` and `GET /metrics` on its primary
allocation, and a *Health push URL* of its own per server – then a stopped instance shows up at once. To update,
restart the servers one after another; their clients RESUME on the others meanwhile. A server that stops right after
the start with `Another gateway version runs on this Redis database` runs a version with another cluster protocol:
stop all others first (see [updating](#9-updating)).

