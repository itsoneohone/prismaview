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
- [x] **`PriceService.createPrice` inserts nothing.** It builds `this.prisma.price.create(...)`
      but neither awaits nor returns it, and a Prisma query only runs when awaited. Nothing
      calls it today; await it (or remove it) before anything does.
- [ ] **The database pool no longer has Prisma 6's defaults.** `PrismaService` sets only the
      connection timeout on the pg adapter; everything else is the pg pool's default (at most
      10 connections, idle connections closed after 10 seconds, no maximum connection
      lifetime), which differs from Prisma 6. Choose the values and set them explicitly.
- [ ] **The static folder `apps/api/public` does not exist.** `nest-cli.json` copies it as an
      asset to `dist/public`, and `app.config.ts` serves static files from it with
      `useStaticAssets`. Create the folder, or drop both settings.

### Found while documenting the code (December 2026)

Found by reading the code, not by running it. Most important first.

- [x] **Users' exchange secrets are stored as plain text.** `access_key.secret` is a plain
      text column and nothing in `src` encrypts it. Decide whether to encrypt it at rest.
      Now encrypted with AES-256-GCM under `ACCESS_KEY_ENCRYPTION_KEY`.
- [x] **A deleted access key can still sync orders.** `AccessKeyOwnerGuard` looks the key up
      without `isDeleted: false`, so `POST /order/sync` accepts a key the user deleted.
- [x] **The order sync can skip a user's orders.** Its duplicate check (`OrderService`, the
      `orderId IN (...)` lookup) is not filtered by user, and `Order.orderId` is unique across
      all users. An order another user already stored is reported as "skipped" and never saved.
- [x] **The error filter may fail on errors that are not HTTP errors.**
      `GlobalExceptionFilter` calls `getStatus()` on everything it catches; a plain `Error`
      (the Kraken sync and the Binance credential check throw them) has none. Confirm with a
      request, then answer such errors with a 500.
      Confirmed (the filter threw a `TypeError`); such errors are now logged and answered
      with a generic 500.
- [x] **Deleting an access key returns its secret to the caller.** `deleteApiKeyById` returns
      the whole row; only the route's 204 status keeps the secret off the wire. Return nothing,
      or strip the secret. Now returns nothing.
- [x] **The access-key guard drops the user id.** Its `select` leaves out `userId`, so the
      exchange client is built with `userId: undefined`. Now selects `userId`.
- [x] **Decide whether the playground stays in the running app.** `/playground/*` calls live
      exchanges with the environment's keys, from GET routes that read a request body.
- [x] **A non-admin on an admin route gets 401, not 403** (`JwtGuard`). Now 403.
- [x] **The sync's "from the start" date is 1 February 1970, local time.** `new Date(1970, 1, 1)`
      counts months from 0. Use the epoch. Now `new Date(0)`.
- [x] **The sync mapper fails on some ccxt orders.** `fee.cost` throws when an order has no
      fee, and a ccxt status with no match (for example "rejected") becomes `undefined`.
      An order with no fee is now saved with a `null` fee; an order whose status has no match
      is left out of the sync and logged.
- [x] **The sync response's `saved.orders` and `saved.count` can disagree.** The list is what
      was tried; the count is what `createMany` inserted. Both now describe the orders really
      inserted (`createManyAndReturn`); an order skipped as a duplicate is reported as skipped.
- [x] **`syncMode`, `startDate` and `endDate` skip DTO validation.** They are read one by one
      with `@Body('field')`; give `POST /order/sync` a DTO. Now `SyncOrdersDto`.
- [x] **Playground bugs:** `exchangeSupports` treats every exchange but Kraken as Bitstamp;
      `sleep(500)` in `paginate` is not awaited; `paginate2` waits 10 minutes while its log says
      60; `fetchOrders` passes seconds where milliseconds are expected.
- [x] **`ExchangeFactory.create` has no fallback.** An unknown exchange name ends in
      `new undefined(...)`; throw a clear error instead. Now throws
      `Unsupported exchange: <name>`.
- [x] **`BaseExchange.loadMarkets` may reload markets every time.** It checks
      `markets?.length`, and ccxt's `markets` is likely an object, which has no length.
      Confirmed: ccxt types it `Dictionary<any> | undefined`. Now checks the object's keys.
- [x] **Price planning bugs** (`PriceService`): a log line prints the wrong variable
      (`unsupportedBtcMarkets` instead of `failedMarkets`), a `true` is pushed where a market
      name belongs, and an optional `params` is destructured, which throws when it is missing.
      Fixed: the log names `failedMarkets`, an unsupported BTC market is listed as
      `{symbol}/BTC`, and `fetchOhlcv` and `_fetchAndSaveOhlcvData` default `params` to `{}`.
- [x] **Production code imports `sleep` from `pactum`,** a test library (`PriceService`).
      Use the helper in `src/shared/utils/time.ts`. Now uses that helper.
- [x] **Three services are provided twice,** which makes second instances: `OrderService` in
      `AppModule`, `PriceService` in `CommandsModule`, `UserService` in `AuthModule`.
      Now each is provided by its own module only; `UserModule` exports `UserService`.
- [ ] **RabbitMQ is connected but unused.** The app starts the microservice and
      `EventsService` builds a client, but nothing sends or receives a message. Decide whether
      to keep it; if handlers are added, `connectMicroservice` needs `inheritAppConfig: true`
      for the global pipe and filter to apply to them.
- [ ] **Nothing is scheduled.** Both `@Cron` jobs are commented out, and `SchedulerService` and
      `PriceSchedulerService` inject services they never use. Remove them or switch them on.
- [x] **The page layout hardcodes `http://localhost:3333`** for socket.io
      (`views/layouts/index.hbs`), whatever `APP_PORT` says.
      Now calls `io()` with no URL, which connects to the page's own origin.
- [x] **`src/shared/README.md` gives a wrong import path** for the exception filter.
      Now names `@/shared/filters/global-exception.filter`, as `app.config.ts` imports it.

### Tests that cannot fail

- [x] **`order.service.spec.ts` has assertions that never run.** Several
      `expect(promise).resolves...` lines have no `await` or `return`.
- [x] **`scheduler.service.spec.ts` has a `describe.only`**, and a test that only asserts `true`
      for a method `SchedulerService` does not have.
- [x] **`exchange.spec.ts` tests say one thing and check another.** Two test names contradict
      their assertions, and one mocks the method it then asserts on.
- [x] **`simple.service.spec.ts` tests a sample service** that no module uses. Remove it.
- [x] **Add unit tests** for `AuthService`, `JwtStrategy`, `JwtGuard`, `AccessKeyOwnerGuard`,
      the order sync and the price fetch, and one that checks no response carries a secret.
- [x] **`test/setup.ts` is empty.** Removed, with its `globalSetup` setting. The Jest scripts
      keep `--experimental-vm-modules`: Jest loads the ES-module NestJS 12 packages through
      require(esm), which needs `vm.SourceTextModule` and so needs the flag.

### Exchange keys: we read trades and nothing else (December 2026)

The promise to users: the app uses their exchange key only to read their trades. The code
keeps it: each exchange has a list of the requests the app may make, and a key that is found to
do more is refused when it is added, and again before each order sync (Kraken only today). The
Kraken and Bitstamp checks still have to be tried with real keys (see Check), and the Bitstamp
item stays open until then. `README.md` tells users which permissions to turn on.
Kraken's permissions below are as its API docs name them (docs.kraken.com, each endpoint's
"API Key Permissions Required" line, read 2026-12-23). Most important first.

- [x] **Kraken: refuse a key that can do more than read trades.** Try one call per
      permission the key must not have; each must come back "permission denied".
      Nothing can change on the account: no call places, cancels or moves anything real.

      | Must be off | Call | Why this call |
      |---|---|---|
      | Query Funds | `Balance` | needs only that permission |
      | Create & modify orders, Cancel & close orders | `CancelOrder` with an order id that cannot exist | needs either one; an id that does not exist cancels nothing |
      | Query ledger entries | `Ledgers` | needs only that permission |
      | Withdraw | `WithdrawStatus` | needs Withdraw *or* Query ledger entries, so once `Ledgers` is denied, a success means Withdraw is on |

      `WithdrawInfo` and `WithdrawMethods` cannot be used: both also need Query Funds, which
      is off, so they are denied either way.

      Done when:
      - a call counts as a pass only when ccxt raises `PermissionDenied`; any other result
        (success, "unknown order", any other error) refuses the key;
      - the 403 names every permission that has to be turned off, in Kraken's words;
      - a unit test per call, with ccxt mocked, covers: denied (pass), success (refused),
        "unknown order" from `CancelOrder` (refused, names trading), any other error
        (refused);
      - no code calls `AddOrder`, `Withdraw` or `WithdrawCancel`.

      Now all four calls run on every new key, and the 403 names each permission to turn off.
- [x] **Kraken: check the key works with closed orders, not the WebSocket token.**
      `GetWebSocketsToken` needs its own permission ("WebSocket interface - On"), which the
      app uses for nothing else, and it says nothing about what else the key can do.
      `ClosedOrders` proves the key is real and can do the one thing the app needs.

      Done when:
      - `validateCredentials` calls closed orders over a window short enough to return no
        orders, and nothing in `src` calls the WebSocket token any more;
      - a key without the WebSocket permission is accepted;
      - a wrong key gets a 403 that no longer mentions websockets;
      - unit tests cover a valid key, a wrong key, and a key without "Query closed orders &
        trades".

      Now asks for the latest closed orders; the WebSocket token call is gone. (It first asked
      for one second in 2010, which Kraken refuses as "Invalid arguments": found with a real
      key, December 2026.)
- [x] **Check the key again before each sync.** The check runs only when the key is added,
      and a user can widen the key on Kraken later.

      Done when:
      - `POST /order/sync` runs the checks from the first item before fetching any order;
      - a key that fails them gets a 403 naming the permission to turn off, and no order is
        fetched or saved;
      - a unit test covers both outcomes.

      Now each sync runs the check of a new key first, with the client that then fetches.
- [x] **Binance: check the key's own permissions.** Today no real Binance key can be added.
      `validateCredentials` calls `fetchStatus`, a public call that never uses the key, so
      it proves nothing. And the balance check refuses every working key, because even a
      read-only Binance key can read the balance (the code's own comment says so). Binance
      can say what a key may do: `GET /sapi/v1/account/apiRestrictions`, which ccxt 4.5.96
      exposes as `sapiGetAccountApiRestrictions`. So no trial calls are needed.

      Done when:
      - the key check calls that endpoint, and accepts the key only if reading is on and
        every permission that can trade, withdraw or move funds is off. The field names
        come from Binance's docs or a recorded real response, not from memory;
      - the 403 names each permission to turn off;
      - the balance check and `fetchStatus` are gone from the Binance key check;
      - unit tests with ccxt mocked cover a read-only key (accepted), one with trading on,
        one with withdrawals on, and a wrong key.

      Now one call to that endpoint is the whole check, and a missing field counts as on.
- [ ] **Bitstamp: refuse a key that can do more than read trades.** Bitstamp has no call that
      lists a key's permissions, and guides by others say they are set per call. So the check
      tries each call that a read-trades key must not be able to make, and each must come back
      "No permission found" (`API0003`, ccxt's `PermissionDenied`). Any other answer refuses
      the key. `user_transactions/`, which reads the user's trades, comes first and shows that
      the key works. It replaced the WebSocket token.

      | Must be off | Call | Why it is harmless |
      |---|---|---|
      | Account balance | `account_balances/` | only reads |
      | Cancel orders | `cancel_order/` with an order id that cannot exist | there is nothing to cancel |
      | Open orders | `open_orders/all/` | only reads |
      | Withdrawal requests | `withdrawal-requests/` | only reads the list |
      | Buy limit order | `buy/btcusd/`, amount 0 | an order of zero buys nothing |
      | Buy market order | `buy/market/btcusd/`, amount 0 | the same |
      | Buy instant order | `buy/instant/btcusd/`, amount 0 | the same |
      | Sell limit order | `sell/btcusd/`, amount 0 | an order of zero sells nothing |
      | Sell market order | `sell/market/btcusd/`, amount 0 | the same |
      | Sell instant order | `sell/instant/btcusd/`, amount 0 | the same |
      | Create crypto withdrawals | `btc_withdrawal/`, amount 0 | a withdrawal of zero moves nothing |
      | Transfer to main account | `transfer-to-main/`, amount 0 | a transfer of zero moves nothing |
      | Transfer from main account | `transfer-from-main/`, amount 0 | the same |

      The names on the left are ours: the labels on Bitstamp's page may differ. The nine calls
      with amount 0 are the only exception to the rule that no code places an order or creates
      a withdrawal or a transfer. The exception covers these calls only, always with amount 0.

      Only BTC is tried, though ccxt lists 101 withdrawal calls, one per coin. This assumes that
      one permission covers all coins, which the test by hand has to confirm.

      The code and its unit tests are in place. This stays open until the test by hand
      ("Try the Bitstamp key checks with two real keys", under Check) confirms that Bitstamp
      checks the permission before the request. If it checks the request first, every Bitstamp
      key is refused.
- [x] **One list of the exchange calls the app may make.** Make the promise something CI
      checks: a new kind of call (placing an order, say) should need a reviewed change to
      one list.

      Done when:
      - one list in code names every ccxt method `KrakenExchange` calls;
      - calling a method that is not on it fails at run time, and a test shows it;
      - a test asserts the exact list, so adding a method shows up in review.

      Now each exchange class has its own list of requests; any other fails before it is sent.
- [x] **An exchange that cannot be reached is a 502, not a 403 or a 500.** Today an
      unexpected error in `validateCredentials` becomes a 403 whose body is built from the ccxt error object,
      and one in `validateCredentialLimitations` becomes a generic 500.

      Done when:
      - a network error, timeout or exchange outage during a key check (when adding a key or
        before a sync) answers 502 "Could not reach the exchange to check the key. Try
        again.";
      - the response carries no ccxt error text; the error is logged;
      - a unit test covers it.

      Now both answer that 502; the log names the error's class and code, not its text.
- [x] **Tell users which permissions to turn on.** Today they find out from a 403.

      Done when:
      - `README.md` has a section on adding a Kraken key: turn on "Query closed orders &
        trades" only, everything else off; and restrict the key to the server's IP address,
        as Kraken's key guide recommends;
      - the 403s from the key checks point to that section.

      Now "Exchange key permissions" in `README.md` covers all three exchanges; each 403 names it.

## Check

- [x] **Try the Kraken key checks with two real keys** (by hand, not in CI). One with only
      "Query closed orders & trades", which must be accepted; one with Query Funds, trading,
      ledger and Withdraw on, which must be refused, naming all four. Kraken's docs give
      the permission each call needs but not the exact error a key without it gets, so this
      confirms that each one really comes back as ccxt's `PermissionDenied`. Record the
      outcome here.

      Done 2026-12-24. It found two faults, both fixed:
      - Kraken refused the closed orders of one second in 2010 ("EGeneral:Invalid arguments",
        perhaps because of the key's "Query start date"), so every key was refused, and the
        answer blamed the key. The check now asks for the latest closed orders, and a request
        Kraken calls malformed is answered with a 500 that says the fault is the app's;
      - Kraken answered "EOrder:Invalid order" to the cancel of `NOSUCH-ORDER-EXISTS` from a
        key that may not cancel: it checks the shape of the id before the permission. The id
        is now `OAAAAA-AAAAA-AAAAAA`, in the shape of a Kraken order id.

      Then: a key with no Funds, trading, ledger or Withdraw permission was accepted (Balance,
      CancelOrder, Ledgers and WithdrawStatus all "EGeneral:Permission denied"). A key with
      Query Funds, both trading permissions and Withdraw on was refused, naming those four:
      Balance and WithdrawStatus went through, and CancelOrder got "EOrder:Invalid order". With
      "Query ledger entries" on, Ledgers goes through and the answer names it and Withdraw. The
      log now names Kraken's answer for every call that is not denied.
- [x] **Try the Bitstamp key checks with two real keys** (by hand, not in CI). One with only
      User transactions on, which must be accepted; one with orders, withdrawals and transfers
      on, which must be refused, naming them. This confirms that the calls with amount 0 come
      back "No permission found" on the first key and something else on the second, and shows
      whether one withdrawal permission covers all coins. Record the outcome here.

      Done 2026-12-24. A key with only "View your transactions" was accepted, once
      activated from Bitstamp's email: all thirteen calls came back "No permission found", the
      orders, withdrawal and transfers of amount 0 included, so Bitstamp looks at the permission
      before the request. A key with every permission but withdrawals (balances, open orders,
      cancel, buy, sell, transfers to and from main) was refused, naming those eleven: balance
      and open orders went through, cancel got "Invalid id POST param.", the orders "Missing
      amount and/or price POST parameters" or a reason by field. Each check took about 22 s.
      Then the same key with withdrawals on (one switch in Bitstamp's form, for all coins): it
      was refused naming all thirteen; "withdrawal-requests" went through and the BTC
      withdrawal of 0 got "amount: Ensure this value is greater than or equal to 1E-7.", so
      Bitstamp let it past the permission. The BTC call stands for every coin.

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

- [ ] **Does the `-tp` option parse?** Run `cli:start -tp 2`: a two-letter option after one
      dash may be read as `-t -p`.
- [x] **Does the built app find its imports?** `app:prod:start` runs `node dist/main` without
      `tsconfig-paths`. Build, then look for `require("@app/` in `dist/main.js`.
      Yes (2026-12-12): after `app:build`, no file in `dist` requires a path alias or `src/...`;
      the Nest build rewrites them to relative paths (74 files with relative requires, 0 with aliases).
- [ ] **Do the end-to-end tests need RabbitMQ running?** Run them with RabbitMQ stopped.
- [ ] **Which port does the app use when `APP_PORT` is unset?**
- [ ] **Does Kraken honour `start`, `end` and `ofs`** the way the order sync assumes, and does
      the last, short page end the loop?
- [ ] **Does the migration history match the schema?** Run `prisma migrate status`.
- [ ] **Does anything connect to the socket.io gateway,** and does the JWT guard protect it?
      It allows any origin. Connect with no token and send `events`.
- [x] **Does a 204 really drop the response body?** It is all that keeps the secret returned by
      `deleteApiKeyById` off the wire.
      No longer matters: since pull request 72, `deleteApiKeyById` returns nothing.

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

- [ ] **Binance order sync.** `BinanceExchange.syncOrders` throws "Implementation missing".
      Open question first: Binance's `allOrders` and `myTrades` need a symbol on every call,
      so a sync must know which markets the user traded. Decide how (every market with the
      user's assets, a list the user gives, or another source) before building.

      Done when:
      - `POST /order/sync` with a Binance key saves the user's orders, with the same
        duplicate handling, fee and status mapping as Kraken;
      - it stays within Binance's request-weight limits;
      - unit tests with ccxt mocked cover paging and a market with no orders.
- [ ] **Bitstamp order sync.** `BitstampExchange` has no `syncOrders`. ccxt has no order
      history for Bitstamp (`fetchOrders` and `fetchClosedOrders` are undefined); it has the
      user's trades (`fetchMyTrades`, through `user_transactions`). Open question first: store
      Bitstamp trades as orders, or add trades to the model.

      Done when:
      - `POST /order/sync` with a Bitstamp key saves the user's history, as decided;
      - unit tests with ccxt mocked cover paging and an empty history.

## Ideas

- **Kraken's other permissions** (Deposit, Earn, Export data, Query open orders & trades):
  decide whether a key with them should be refused too. None lets anyone trade or withdraw.
- **Kraken's withdrawal calls are deprecated.** `WithdrawStatus` "will remain active but will
  no longer receive updates"; Kraken points to its Funding (Beta) API. Move the check when
  that API is out of beta.
