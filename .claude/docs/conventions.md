---
type: reference
title: PrismaView code conventions
description: The patterns apps/api follows — tools and versions, style, tests, commits, errors and file layout — and the rules a change must respect.
tags: [conventions, nestjs, testing]
timestamp: 2026-12-26
---

# Code Conventions

<!-- Fill this in with your project's specific patterns and style guide. -->

Paths are relative to `apps/api/` unless they start at the repository root. See
[architecture](architecture.md) for how the parts fit together.

## Language & Framework

<!-- Primary language, framework version, runtime -->

- TypeScript on Node 26 (`engines.node >=26.0`; `mise.toml` pins Node 26.15.0 and pnpm 10.12.1).
- NestJS 12 with Express; Prisma 7 with the `pg` driver adapter; ccxt for exchanges;
  nest-commander for the command line.
- **Two TypeScript packages, on purpose.** `typescript` is `@typescript/typescript6`, which
  typescript-eslint, ts-jest, ts-node and the Nest build need; `typescript7` is TypeScript 7.0.2
  and runs the type check (`types:check`). The README explains why.
- pnpm workspace with Turborepo; run scripts with `pnpm --filter api run <script>` or the root
  scripts (`build`, `lint`, `test`, `dev`).

## Code Style

<!-- Formatting, linting, naming conventions -->

- Prettier: single quotes, trailing commas (`apps/api/.prettierrc`). Check with `format:check`.
- ESLint flat config (`eslint.config.mjs`): `@eslint/js` and typescript-eslint recommended
  rules plus prettier; `any` is allowed; `src/generated/**` is ignored.
- Files are `kebab-case.<role>.ts` (`access-key.service.ts`, `pv-cache.interceptor.ts`,
  `exchange.factory.ts`); classes are PascalCase with the role as suffix (`PVCacheInterceptor`).
- Import through the path aliases (`@order/...`, `@shared/...`). The code also uses
  `src/...` and `@/...` in places.
- **Adding a path alias takes three edits:** `tsconfig.json` `paths`, `package.json`
  `jest.moduleNameMapper` and `test/jest-e2e.json` `moduleNameMapper`.

## Rules a change must respect

- **Scope every query to the signed-in user.** Order and access-key reads and writes filter by
  `userId` (`@GetUserFromJwt('id')`), the order sync's duplicate check included.
- **Money and quantities are `Decimal`**, never JavaScript numbers: the columns are
  `Decimal(36,18)`, except in `Order`, which has `Decimal(20,8)` (`fee` a nullable
  `Decimal(16,8)`, `null` when the exchange gives no fee),
  and new code builds amounts with Prisma's `Decimal`
  (for orders, the sync still passes ccxt's numbers straight to the columns; the amounts of trades and
  ledger rows never go through a JavaScript number).
  The `timestamp` of `Order` and `Price` is a `BigInt`; `Trade`, `Transfer` and `LedgerEntry` have only
  `datetime`.
- **Never return an access key's secret** from the API, and store it only encrypted: it is
  encrypted only in `AccessKeyService` create and decrypted only in the order sync, through
  `SecretCipherService`.
- **New routes are protected by default** (global `JwtGuard`); mark a route `@PublicRoute()`
  only when it must be open, and use `@AdminRoute()` for admin-only routes.
- **Validate input with DTOs** (class-validator, with class-transformer `@Type(() => Number)` for
  numbers in a query or a body, as `PaginateDto` and `SyncOrdersDto` do); never read body fields
  one by one with `@Body('field')`. The global pipe strips unknown fields. Paginated lists take `PaginateDto` (limit at most 20)
  and return `PaginateResultDto` `{data, count, hasMore}`.
- **Clear a cached list when its data changes**: a service that changes what a cached route
  returns calls `clearPVUserCache` for that user and route, as `AccessKeyService` does.
- **Schema changes go through a migration** (`db:dev:migrate`, which runs `prisma migrate dev`);
  never edit `src/generated`. A new migration must not drop the unique index
  `order_userId_orderId_no_exchange_key`: it is written by hand in SQL, and Prisma does not know it.
  To check that the migrations give the schema, run `prisma migrate deploy` on an empty database, then
  `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`. It must
  find no difference; it does not look at that index.
- **Never store a wallet address**: take every address out of an exchange's answer before it goes
  into `LedgerEntry.rawData` or `Transfer.rawData`. For a ledger row, only the fields known to hold
  none are stored.

## Testing

<!-- Test framework, conventions, coverage expectations -->

- Jest 30 with ts-jest. Unit specs (`*.spec.ts`) sit beside the code in a `test/` or
  `__tests__/` folder; run them with `test:run` (the Jest settings are in `package.json`).
- Every `test:*` script runs Jest through `node --experimental-vm-modules`. Keep the flag: Jest
  needs it to load the ES-module NestJS 12 packages. There is no global setup file.
- Unit tests mock their dependencies, never the method under test. Prisma is mocked one of three
  ways: `mockDeep<PrismaClient>()` from jest-mock-extended given with `useValue`;
  `jest.mock('.../prisma/prisma.service.ts')`, which picks up
  `src/prisma/__mocks__/prisma.service.ts`; or, for the order sync, `syncTables()`
  (`src/order/stubs/sync-tables.ts`), which keeps the tables in memory. Other services and the cache
  are `jest.fn()` objects given with `useValue`; an exchange call is stubbed at the ccxt method, or the
  real client runs on a faked network (`fakeNetwork` in `src/lib/exchange/stubs`). Test data comes
  from `stubs/` folders (faker).
- Always `await` (or return) `expect(promise).resolves` and `.rejects`; without it the assertion
  never runs. Never commit `describe.only` or `it.only`, or a test that only asserts `true`. A
  test's name says what it checks.
- End-to-end: `test/app.e2e-spec.ts` (with `test/access-key-encryption-key.e2e-spec.ts`, the
  start-time check of the encryption key, and `test/interrupted-sync.e2e-spec.ts`, how a sync's
  job recovers from a stop of the API, a sync that hangs and a database error, and that trades and
  ledger rows are stored and built once), run with
  `test:e2e:run` against a real PostgreSQL and Redis. `app.e2e-spec.ts` boots the HTTP app from
  `appMetadata`, so the start hook of the `AppModule` class does not run there; a test of the
  hook builds `AppModule` with `NestFactory`, or calls it on a `new AppModule` with fake timers
  (`src/app/__tests__/app.module.spec.ts`). `app.e2e-spec.ts` calls the app over HTTP with
  pactum, and
  empties the user, user setting, access key, order, trade, transfer, ledger entry, order sync job and
  sync progress tables first. **It refuses
  to run unless the database in `DATABASE_URL` ends in `_test`**; every spec that empties the
  database calls `assertTestDatabase` (`test/assert-test-database.ts`) first. It stubs the
  exchange credential check.
  It reads `apps/api/.env.test` (copy `.env.test.example`), which must also hold
  `ACCESS_KEY_ENCRYPTION_KEY`, because the app does not start without it.
- No coverage threshold is set; `test:cov` reports coverage.

## Git Workflow

<!-- Branch naming, commit message format, PR process -->

- Every change reaches `main` through a pull request; CI must pass. A pull request that changes
  only documentation skips the checks.
- Commit messages: `type(scope) - Sentence`, types such as `fix`, `chore`, `test`, `docs`,
  `refactor`, `ci`, `build`; the usual scopes are `api` and `deps`, and the scope is often left
  out for `docs` (for example
  `fix(api) - Keep create and delete working when the cache fails`).
- Documentation moves in the same change as the code it describes (see "Keeping docs in sync"
  in `CLAUDE.md`).

## Error Handling

<!-- Patterns for error handling, logging, monitoring -->

- Throw Nest's built-in HTTP exceptions (`NotFoundException`, `ForbiddenException`,
  `BadRequestException`).
- Validation errors and unique-key violations answer 400 with `{ message: [{ field, error: [...] }] }`,
  except that starting a sync of an access key whose sync is already running answers 409 with the
  running job's `jobId`. Any other error that is not an HTTP exception is logged and answers 500.
  An error that ends an order sync after its 202 has no request to answer: the job ends as
  `FAILED`, with a message that names the part, if one had begun, then gives what the request would
  have answered. Two exceptions: if that cannot be
  saved, the job stays `RUNNING` until the check for dead jobs marks it, with the check's own
  message; a job that the check has marked already keeps that message (step 7 of "Orders: sync
  from an exchange" in [architecture](architecture.md)).
- Log with a per-class `new Logger(ClassName.name)`, or in a file of functions a logger with a fixed name.
- In the order sync, log a database error by its class and code, with the stack if it helps to find the
  fault, never its text, which can quote amounts.

## File Organization

<!-- How to organize new files, naming patterns -->

- One folder per feature under `src/` with its module, controller, service, `dto/`; its tests
  go in a `test/` or `__tests__/` folder (`src/commands` has none yet).
- Code shared by features goes in `src/shared` (Nest-independent helpers, DTOs, cache,
  filters) or `src/lib` (exchange clients).
