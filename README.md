<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/.assets/eventsub-gateway-readme-banner.svg">
    <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/.assets/eventsub-gateway-readme-banner-dark.svg">
    <img src="https://raw.githubusercontent.com/twive-app/eventsub-gateway/main/.assets/eventsub-gateway-readme-banner-dark.svg" alt="eventsub-gateway" width="600"/>
  </picture>
</p>

<p align="center">
  <strong>
    All of Twitch EventSub through one WebSocket connection. Your app connects with its client id and secret – the
    gateway handles everything around it: the conduit, creating subscriptions for every authorized user,
    watching revocations and replaying missed events after a reconnect.
  </strong>
</p>

<p align="center">
  <a href="https://github.com/twive-app/eventsub-gateway/releases/latest"><img src="https://img.shields.io/github/v/release/twive-app/eventsub-gateway?sort=semver&display_name=tag&label=release" alt="latest release" /></a>
  <a href="https://github.com/twive-app/eventsub-gateway/pkgs/container/eventsub-gateway"><img src="https://img.shields.io/badge/image-ghcr.io%2Ftwive--app%2Feventsub--gateway-2496ed?logo=docker&logoColor=fff" alt="docker image" /></a>
  <a href="https://github.com/twive-app/eventsub-gateway/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/twive-app/eventsub-gateway/ci.yml?branch=main&label=ci" alt="ci" /></a>
  <a href="https://github.com/twive-app/eventsub-gateway/blob/main/LICENSE"><img src="https://img.shields.io/github/license/twive-app/eventsub-gateway" alt="license" /></a>
  <a href="https://github.com/twive-app/eventsub-gateway/commits/main"><img src="https://img.shields.io/github/last-commit/twive-app/eventsub-gateway.svg?logo=github&logoColor=ffffff" alt="last commit" /></a>
  <a href="https://github.com/twive-app/eventsub-gateway/graphs/contributors"><img src="https://img.shields.io/github/contributors/twive-app/eventsub-gateway.svg?maxAge=3600&logo=github&logoColor=fff&color=00c7be" alt="contributors" /></a>
</p>

> [!WARNING]
> **Work in progress.** The gateway is covered by unit, flow and integration tests, but it has not yet been tested in
> production at scale – many apps, many users, high event volume. The protocol and the configuration may still change
> before a stable `v1.0.0`. Please [open an issue](https://github.com/twive-app/eventsub-gateway/issues/new/choose)
> when something doesn't work.

## How it works

<p align="center">
  <img src="https://docs.twive.app/images/diagrams/gateway-flow.svg" alt="Twitch EventSub sends webhooks to the EventSub Gateway, which forwards the events to your app over a WebSocket" width="680"/>
</p>

One gateway serves any number of apps. Every app that connects brings its own Twitch client id and secret: the gateway
sets up a conduit for it, subscribes to the events of every user who authorizes the app and forwards them over the
WebSocket – the app needs no webhook endpoint, no conduit and no subscription calls of its own ([how it
works](https://docs.twive.app/eventsub-gateway/overview#how-it-works)).

## Get started

The gateway runs in two ways – same software, same protocol, only the URL changes ([cloud or
self-hosted](https://docs.twive.app/eventsub-gateway/cloud-or-self-hosted)):

- **Cloud:** connect to `wss://gateway.twive.app/?v=1` – nothing to set up. The
  [quickstart](https://docs.twive.app/eventsub-gateway/quickstart) takes you from a new Twitch application to the first
  event.
- **Self-hosted:** run it on your own server with [Docker
  Compose](https://docs.twive.app/eventsub-gateway/self-hosting/docker-compose), as a [standalone
  executable](https://docs.twive.app/eventsub-gateway/self-hosting/without-docker) or in the [Pelican
  Panel](https://docs.twive.app/eventsub-gateway/self-hosting/pelican) – start with the
  [requirements](https://docs.twive.app/eventsub-gateway/self-hosting/requirements).

An app speaks a small protocol – HELLO, IDENTIFY, heartbeats, DISPATCH:

```js
const socket = new WebSocket("wss://gateway.twive.app/?v=1");
let seq = null;

socket.onmessage = ({data}) => {
    const {op, d, s, t} = JSON.parse(data);
    if (s !== null) seq = s;

    if (op === 0) { // HELLO: start heartbeating, then IDENTIFY with your Twitch app
        setInterval(() => socket.send(JSON.stringify({op: 4, d: seq})), d.heartbeatInterval);
        socket.send(JSON.stringify({op: 1, d: {clientId, clientSecret, subscriptionTypes: ["channel.chat.message"]}}));
    }
    if (op === 3) console.log(t, d); // DISPATCH: READY, USER_SUBSCRIBED, CHANNEL_CHAT_MESSAGE, …
};
```

Reconnecting and RESUME without losing events are in [sessions and
resume](https://docs.twive.app/eventsub-gateway/guides/sessions-and-resume) and the complete [example
client](https://docs.twive.app/eventsub-gateway/guides/example-client).

## Features

**Events and sessions**

- **One connection, every event:** every notification reaches all sessions of your application as `DISPATCH`, the
  `event` object unchanged ([events](https://docs.twive.app/eventsub-gateway/reference/events)). Several clients of the
  same app share one conduit.
- **Two filters:** `subscriptionTypes` decides what your app subscribes to at all, `events` what reaches one session
  ([subscriptionTypes or
  events?](https://docs.twive.app/eventsub-gateway/guides/identify-and-filters#subscriptiontypes-or-events)).
- **Sharding for many channels:** split the channels of one app over several processes with `shard: [id, count]`
  ([sharding](https://docs.twive.app/eventsub-gateway/guides/sharding)).
- **Nothing gets lost:** events carry gap-free sequence numbers; a dropped connection `RESUME`s and gets every missed
  event replayed, even across gateway restarts ([sessions and
  resume](https://docs.twive.app/eventsub-gateway/guides/sessions-and-resume)).
- **Everything for your own Helix calls:** READY hands over a valid app access token, the conduit id and the users who
  authorized the app ([READY](https://docs.twive.app/eventsub-gateway/reference/ready)).

**Subscriptions**

- **Automatic per user:** when a user authorizes the app, the gateway subscribes to every event the granted scopes allow
  – or only the types your app picked – and tells your app with `USER_SUBSCRIBED` ([event types and
  scopes](https://docs.twive.app/eventsub-gateway/reference/event-types)).
- **Chat as your bot:** with a `botUserId` the chat subscriptions use your bot account ([your
  bot](https://docs.twive.app/eventsub-gateway/guides/identify-and-filters#your-bot)).
- **Other channels:** subscribe to events that need no authorization (e.g. `stream.online`) for any channel, and list
  every subscription with its cost ([subscribing to other
  channels](https://docs.twive.app/eventsub-gateway/guides/subscribing-to-other-channels)).
- **Failures are reported, not hidden:** `SUBSCRIPTION_FAILED` and `SUBSCRIPTION_REVOKED` tell your app what Twitch
  refused or revoked and why ([gateway
  events](https://docs.twive.app/eventsub-gateway/reference/events#gateway-events)).

**Self-repair**

- **Conduit check:** while clients are connected, a disabled shard is enabled again, a deleted conduit is replaced with
  all its subscriptions, and revoked authorization subscriptions are created again.
- **Revocations by reason:** subscriptions Twitch revoked although the user still authorizes the app are created again;
  a deleted account is forgotten.
- **Redis loss:** the next IDENTIFY takes the users and subscriptions over from the old conduit.
- **Restarts:** clients get RECONNECT and RESUME afterward; webhooks still being processed are finished first.

**Security**

- **Webhooks:** signature check, replay protection and de-duplication of Twitch's retries.
- **Credentials:** the client secret is never stored (only a keyed hash), secrets and tokens never appear in logs;
  repeated wrong credentials block the address for a while ([your client
  secret](https://docs.twive.app/eventsub-gateway/overview#your-client-secret)).
- **Limits:** message rate limit per connection, connection limits per address, slow clients are disconnected before
  they miss more than they can RESUME ([limits](https://docs.twive.app/eventsub-gateway/configuration/limits)).
- **Supply chain:** images and release binaries carry a signed build provenance (`gh attestation verify`), images an
  SBOM; a dependency audit and an image scan run in CI.

**Self-hosting**

- **Easy to run:** one Docker image (`linux/amd64`, `linux/arm64`), standalone Linux executables or a Pelican egg;
  [several instances](https://docs.twive.app/eventsub-gateway/self-hosting/several-instances) on one Redis act as one
  gateway.
- **Monitoring:** `GET /health`, push monitoring, Prometheus metrics and JSON logs
  ([monitoring](https://docs.twive.app/eventsub-gateway/operations/monitoring)).
- **Cleans up and paces itself:** inactive apps are removed, and every instance shares Twitch's rate limit per app
  ([limits](https://docs.twive.app/eventsub-gateway/configuration/limits)).

## Documentation

The documentation lives at **[docs.twive.app](https://docs.twive.app/eventsub-gateway/overview)** – for app developers
and for running your own gateway. Versions and image tags are under
[updating](https://docs.twive.app/eventsub-gateway/operations/updating), every release lists its changes in the [release
notes](https://github.com/twive-app/eventsub-gateway/releases).

| Document                                | Content                                                        |
|-----------------------------------------|----------------------------------------------------------------|
| [Contributing](.github/CONTRIBUTING.md) | Development setup, scripts, commit rules, pull requests        |
| [Codebase](.github/CODEBASE.md)         | Project structure and code conventions                         |
| [Releasing](.github/RELEASING.md)       | Release process, image tags and automatic builds (maintainers) |
| [Security](.github/SECURITY.md)         | Report vulnerabilities privately, not as an issue              |

## Contributing

Contributions are welcome! Branch from `dev`, follow the commit rules and open a pull request against `dev` – the
[Contributing Guide](.github/CONTRIBUTING.md) has the details.

## License

[MIT](LICENSE) – eventsub-gateway is a part of [twive.app](https://twive.app) and not affiliated with Twitch.
