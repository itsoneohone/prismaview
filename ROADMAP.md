# Roadmap

What needs fixing, what gets upgraded next, and what we want to build. One line per item.
Tick an item in the same pull request that finishes it. New ideas go at the bottom, under
"Ideas", with one sentence on why.

## Fix

Found while reviewing the dependency update of December 2026. None was caused by it.

- [x] **The end-to-end tests cannot load.** `apps/api/test/jest-e2e.json` does not map the
      path aliases (`@auth/...`, `@app/...`), so the suite fails at its first import. Once
      mapped, it also needs the same `transformIgnorePatterns` line as the unit tests, because
      ccxt loads packages that ship only as ES modules.
- [ ] **The cache interceptors have no tests.** `PVCacheInterceptor` builds the cache key that
      keeps one user's cached response apart from another's. Test: two users get two keys; a
      request with no user gets no user prefix.
- [ ] **The cache interceptors cache requests the cache library declines.** When the library
      returns no key (any request that is not a GET), both interceptors still build one ending
      in `undefined`. They should return nothing in that case.
- [ ] **`PVCacheKeyInterceptor` is unused and does not await the key.** Remove it, or await
      `super.trackBy()` as `PVCacheInterceptor` now does.
- [ ] **The access-key list stays stale after a create or delete** until the cache entry
      expires. Clear the user's entry on create and delete.
- [ ] **The Bitstamp credentials test no longer talks to Bitstamp.** It now checks only our own
      handling of an authentication error. Decide whether a separate, opt-in test against the
      real API is worth having.

## Check

- [x] **A check that starts the app.** Lint, types and unit tests pass without the app ever
      starting. Add a check that boots it against the local database and Redis and calls one
      route. Needed before the framework, cache and database upgrades below.
- [x] **Log in with a password created before the December 2026 update**, to confirm the
      argon2 update still accepts existing password hashes.

- [ ] **Try the RabbitMQ packages against a real broker.** `amqplib` 2 and
      `amqp-connection-manager` 5 passed the checks, but no check connects to RabbitMQ.
- [ ] **Pin the Node version.** The project needs Node 22.12 or later and nothing enforces it.
      Do it with the move to mise, so the same file serves the machine and CI.

## Upgrade

New major versions, least risky first. One pull request each.

- [x] Small tools: `dotenv-cli` 11, `amqplib` 2 with `amqp-connection-manager` 5. `globals` and
      `yargs` were unused and removed.
- [ ] `@faker-js/faker` 10. Closes a high-severity advisory. It ships only as ES modules, so
      the Jest settings need a change.
- [ ] `eslint` 10 with `@eslint/js` 10.
- [ ] `jest` 30 with `@types/jest` 30.
- [ ] Redis and cache packages together: `redis` 6, `keyv` 6, `@keyv/redis` 6,
      `cache-manager` 7, `cacheable` 2, `connect-redis` 11.
- [ ] NestJS 12, all `@nestjs/*` packages together.
- [ ] Prisma 7. Closes the high-severity advisory in `deepmerge-ts`.
- [ ] TypeScript 7.
- [ ] PostgreSQL 16 to 19 in `docker-compose.yml`. Needs a dump and restore of the local data
      folder.

Held on purpose: `@types/node` stays on 22 to match the Node version in use.

Advisories with no fix available yet: `hbs` (no fixed version published); `glob` and
`minimatch` under the Nest command-line tool and Jest (fixed by their next majors).

## Build

- [ ] Nothing listed yet.

## Ideas

- Nothing listed yet.
