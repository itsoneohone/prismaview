# Roadmap

What needs fixing, what gets upgraded next, and what we want to build. One line per item.
Tick an item in the same pull request that finishes it. New ideas go at the bottom, under
"Ideas", with one sentence on why.

## Fix

Found while reviewing the dependency update of December 2026. None was caused by it.

- [x] **The end-to-end tests cannot load.** `apps/api/test/jest-e2e.json` does not map the
      path aliases (`@auth/...`, `@app/...`), so the suite fails at its first import. Once
      mapped, it uses the same `transformIgnorePatterns` line as the unit tests, `/node_modules/`:
      packages that ship only as ES modules load natively under `--experimental-vm-modules`.
- [x] **The cache interceptors have no tests.** `PVCacheInterceptor` builds the cache key that
      keeps one user's cached response apart from another's. Test: two users get two keys; a
      request with no user gets no user prefix.
- [x] **The cache interceptors cache requests the cache library declines.** When the library
      returns no key (any request that is not a GET), both interceptors still build one ending
      in `undefined`. They should return nothing in that case.
- [x] **`PVCacheKeyInterceptor` is unused and does not await the key.** Remove it, or await
      `super.trackBy()` as `PVCacheInterceptor` now does.
- [x] **The access-key list stays stale after a create or delete** until the cache entry
      expires. Clear the user's entry on create and delete.
- [x] **Remove the session sign-in.** The app signs users in with JWT; the cookie-session
      path has been switched off in `main.ts` since that move, and nothing tests it. Remove
      its setup in `app.config.ts`, the session guard, the unused `signin-session` route and
      the session types, and the packages only it uses (`connect-redis`, `express-session`,
      `@types/express-session`, and `redis` if nothing else imports it). This also removes
      the workaround that loads `connect-redis`, an ES-module-only package, from CommonJS.
- [ ] **The Bitstamp credentials test no longer talks to Bitstamp.** It now checks only our own
      handling of an authentication error. Decide whether a separate, opt-in test against the
      real API is worth having.
- [ ] **`PriceService.createPrice` inserts nothing.** It builds `this.prisma.price.create(...)`
      but neither awaits nor returns it, and a Prisma query only runs when awaited. Nothing
      calls it today; await it (or remove it) before anything does.
- [ ] **The database pool no longer has Prisma 6's defaults.** `PrismaService` sets only the
      connection timeout on the pg adapter; everything else is the pg pool's default (at most
      10 connections, idle connections closed after 10 seconds, no maximum connection
      lifetime), which differs from Prisma 6. Choose the values and set them explicitly.
- [ ] **The static folder `apps/api/public` does not exist.** `nest-cli.json` copies it as an
      asset to `dist/public`, and `app.config.ts` serves static files from it with
      `useStaticAssets`. Create the folder, or drop both settings.

## Check

- [x] **A check that starts the app.** Lint, types and unit tests pass without the app ever
      starting. Add a check that boots it against the local database and Redis and calls one
      route. Needed before the framework, cache and database upgrades below.
- [x] **Log in with a password created before the December 2026 update**, to confirm the
      argon2 update still accepts existing password hashes.

- [ ] **Try the RabbitMQ packages against a real broker.** `amqplib` 2 and
      `amqp-connection-manager` 5 passed the checks, but no check connects to RabbitMQ.
- [x] **Pin the Node version.** `mise.toml` pins Node 26.15.0 and pnpm 10.12.1, and `engines`
      asks for Node 26 or later. CI does not read `mise.toml`: the workflow names Node 26 itself.
- [ ] **Run the command-line entry.** `src/cli.ts` (nest-commander) is linted and type-checked
      but no test or CI job runs it. `nest-commander` 3.21 accepts NestJS 12, but its own
      dependency `@golevelup/nestjs-discovery` 7.0.3 declares NestJS `^11.1.21` as its peer.

## Upgrade

New major versions, least risky first. One pull request each.

- [x] Small tools: `dotenv-cli` 11, `amqplib` 2 with `amqp-connection-manager` 5. `globals` and
      `yargs` were unused and removed.
- [x] `@faker-js/faker` 10. Closes a high-severity advisory. It ships only as ES modules, so
      the Jest settings need a change.
- [x] `eslint` 10 with `@eslint/js` 10.
- [x] `jest` 30 with `@types/jest` 30.
- [x] Redis and cache packages together: `redis` 6, `keyv` 6, `@keyv/redis` 6,
      `cache-manager` 7, `cacheable` 2, `connect-redis` 11.
- [x] NestJS 12, all `@nestjs/*` packages together.
- [x] Prisma 7. Closes the high-severity advisory in `deepmerge-ts`.
- [x] Move `apps/api/tsconfig.json` off `baseUrl`. TypeScript 6 deprecates it ("will stop
      functioning in TypeScript 7.0"); `"ignoreDeprecations": "6.0"` silences that for now.
      Needed before TypeScript 7.
- [x] TypeScript 7. TypeScript 7.0 does the type check (`types:check`); the tools that need the
      compiler API (typescript-eslint, ts-jest, Nest CLI, ts-node) load TypeScript 6 through
      `@typescript/typescript6` installed as `typescript`. See "TypeScript" in `README.md`.
- [x] PostgreSQL 16 to 19, in `docker-compose.yml` (both databases) and in the CI end-to-end
      job. The image keeps its data under `/var/lib/postgresql` from 18 on, so the volume
      mounts moved there. Local data folders are recreated, not dumped and restored: see
      "Moving from PostgreSQL 16 to 19" in `README.md`.
- [ ] Prisma 8. Release candidates only so far: the `latest` tag points at `8.0.0-rc.42`.

`@types/node` is on 26, matching the Node 26 floor in `engines`.

Advisories still open (`pnpm audit`, December 2026; all moderate). Every copy below is already
the newest release of its major (for `glob` 13 through the root `pnpm.overrides`); each
advisory is fixed only in a later major, or not at all.

- `hbs` 4.4.0, GHSA-7f5c-rpf4-86p8. A direct dependency of `apps/api`, in code the server
  runs. No fixed version is published: 4.4.0 is the latest. Closed only by a fixed `hbs`
  release or by replacing `hbs`.
- `glob`, GHSA-c6wh-w8c3-cv3g and GHSA-qxr8-q827-836c (fixed in 14.0.6). Copy 13.0.7 comes
  from `jest` → `@jest/reporters` (`glob` `^13.0.6`); copy 10.5.0 (GHSA-c6wh only) from
  `jest` → `@jest/transform` → `babel-plugin-istanbul` 8 → `test-exclude` 7 (`glob`
  `^10.4.1`). Development tools only. 13.0.7 and 10.5.0 are the newest of their majors.
- `glob` 10.5.0, GHSA-3g3m-2fjr-6pw4 (fixed in 13.0.7), the `test-exclude` copy above.
  Even the newest `babel-plugin-istanbul` (8.0.2) asks for `test-exclude` `^7.0.1`.
  Development tools only.
- `minimatch`, GHSA-g3hv-75wg-m249 (fixed in 11.0.1) and GHSA-c859-jr93-m5j4 (fixed in
  11.0.8). Copy 10.2.6 comes from `glob` 13 (`minimatch` `^10.2.2`), copy 9.0.9 from `glob` 10
  (`^9.0.4`), both under `jest` as above. Development tools only. Both are the newest of their
  majors.

All the `glob` and `minimatch` advisories close only with a `jest` release whose
`@jest/reporters` and `@jest/transform` accept `glob` 14 or later (`minimatch` 11 comes with
it). `jest` 30.5.2, the version installed, is the latest published, so none exists yet.

## Build

- [ ] Nothing listed yet.

## Ideas

- Nothing listed yet.
