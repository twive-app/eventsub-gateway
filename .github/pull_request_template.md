<!-- Thanks for contributing! Pull requests go against `dev`. Please fill in what applies and delete the rest. -->

## What does this change?

<!-- A short summary – which part of the gateway (protocol, EventSub, HTTP endpoints, configuration, deployment)
     and why. -->

Closes #

## How was it tested?

<!-- New or changed tests, and what you tried by hand – e.g. `bun run dev` with `examples/eventsub-gateway-client.mjs`,
     the Twitch CLI or `docker compose up --build`. -->

-

## Upgrade notes

<!-- Only if clients or operators have to do something: a changed protocol, a renamed or removed environment
     variable, a change to compose.yml or the Pelican egg. What changes, and what they have to do. Delete the section
     otherwise. -->

## Checklist

- [ ] The code follows the
  [Codebase Structure](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CODEBASE.md) – naming, beans,
  formatting, log fields
- [ ] Every commit is a [conventional commit](https://www.conventionalcommits.org) (`type(Scope): subject`, see the
  [Contributing Guide](https://github.com/twive-app/eventsub-gateway/blob/main/.github/CONTRIBUTING.md))
- [ ] `bun run typecheck`, `bun run lint:check` and `bun test` (with `TEST_REDIS_URL`) pass – new code comes with
  tests, the CI needs at least 90 % coverage in total
- [ ] Protocol changes are in `src/gateway/GatewayProtocol.ts` and the reference on docs.twive.app together – opcodes
      and close codes are never renumbered, `examples/eventsub-gateway-client.mjs` is updated when clients have to react
- [ ] A new or changed environment variable is in `ConfigSchema.ts`, `EnvMapping.ts`, `.env.example`,
  `pelican/egg-eventsub-gateway.yaml` and the variables page on docs.twive.app
- [ ] A new EventSub type or scope is in `EventSubScopeRules.ts` with the highest version Twitch offers, and has a test
- [ ] Docs are updated where users, operators or contributors notice the change (`README.md`, `.github/`,
      docs.twive.app)
- [ ] The version in `package.json` stays `0.0.0` – releases take it from the tag
- [ ] No secrets – client secrets, tokens or the webhook secret – in code, logs, tests or screenshots
- [ ] Made with AI help (e.g. Claude Code)? Then I have reviewed every change myself – leave unchecked if not

<!-- Pull requests are merged into dev with a merge commit; releases are cut from main (see .github/RELEASING.md). -->
