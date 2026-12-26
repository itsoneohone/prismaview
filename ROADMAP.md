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
      was tried; the count is what `createMany` inserted. Both were then made to describe the orders
      really inserted. Since the sync runs in the background there is no such list: the job's
      `savedCount` is what `createMany` inserted, and an order skipped as a duplicate counts as
      skipped.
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

### Exchange keys: we read the user's history and nothing else (December 2026)

The promise to users: the app uses their exchange key only to read their history (trades,
deposits, withdrawals and rewards), and refuses a key that can trade, withdraw or move funds. Until
December 2026 it was to read their trades only, which is what the items below say. The code
keeps the promise: each exchange has a list of the requests the app may make, and a key that is
found to do more is refused when it is added, and again before each order sync (Kraken only
today). The Bitstamp item is still open. `README.md` tells users which permissions to turn on.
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
      Since then, Kraken's own list of the key's permissions has replaced the four calls, and
      "Query ledger entries" may be on: see "Kraken key check from the key's own list of
      permissions" under Build.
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

### Kraken order sync (December 2026)

Found by reading `KrakenExchange.syncOrders`, `OrderService.syncOrders`, the order mapper and
ccxt 4.5.96, and by running ccxt offline with made-up answers. Kraken's own behaviour is as
its docs give it (see Check); none of this was run against Kraken.

- [x] **The sync pages by offset, which Kraken has deprecated.** It passes `ofs`; Kraken's
      docs point to `with_cursor` and `cursor`. ccxt's `fetchClosedOrders` returns only the
      orders and drops the cursor, so the sync needs the raw `privatePostClosedOrders`.

      Done when:
      - pages are asked for with `with_cursor`, then with the `cursor` of
        `result.cursor.next`, and the sync ends when an answer has no next cursor;
      - no `ofs` is sent, and neither `count` nor the size of a page decides what to ask for;
      - unit tests with ccxt mocked cover one page, several pages and no orders.

      Now each page is asked for with the cursor of the one before; a repeated cursor fails.
- [x] **A long sync can reach Kraken's rate limit, and nothing retries.** ccxt already spaces
      `ClosedOrders` calls 3 seconds apart (`rateLimit` 1000 ms, cost 3), raw calls too. A
      Starter key's counter (maximum 15, falling by 0.33 a second) then holds if a call counts
      1, and fills after about 15 calls if it counts 2. The key check just before the sync
      spends part of it. Today a rate-limit answer with HTTP 200 does not even fail the sync
      (see below); only HTTP 429 does.

      Done when:
      - the time between calls suits a Starter key, counting a `ClosedOrders` call as 2 and
        the calls of the key check just before;
      - a rate-limit error on a page of orders is retried after a wait, a limited number of
        times, and then the sync fails; one while the markets load fails it at once with a 503,
        as those are public requests, which do not count against the key;
      - unit tests cover a retry that succeeds and retries that run out.

      Now `KrakenPacer` retries 2 times a page, 4 a sync, and since 2026-12-25 spaces the calls for a
      Starter key only after a refusal.
- [x] **The RECENT sync can miss orders.** It starts at the open time of the newest stored
      order, and Kraken's default `closetime` (`both`) asks for orders opened after `start`
      and closed by `end`. An order opened before that start and closed since is never
      fetched. RANGE leaves out orders opened before its start and closed inside it. ALL has
      the gap too, and ends at the oldest stored order, so it cannot recover an order that was
      missed earlier.

      Done when:
      - the sync selects orders by their close time (`closetime: close`), and RECENT starts
        where no order closed since the last sync can be left out, unless the user changed the
        date of a stored order, which one `ALL` sync repairs (after the date is corrected, if
        it is in the future);
      - ALL asks for the whole history up to now, and skips the orders already stored;
      - a sync that fails part of the way does not make a later RECENT sync miss the rest
        (pages come most recent first);
      - unit tests cover an order opened before the newest stored one and closed after it.

      Now all modes go by close time, and ALL runs to now. Since 2026-12-26 a failed sync keeps the
      pages it saved, and RECENT reads what is left.
- [x] **Every sync error is a generic 500.** Both `syncOrders` methods rethrow a plain
      `Error`, so the user cannot tell a refused key from an outage or a rate limit.

      Done when:
      - an authentication or permission error answers 403;
      - a network error, timeout or outage answers 502 with the key check's text;
      - a rate limit that outlasts the retries answers 503;
      - no response carries ccxt's text, and unit tests cover each case.

      Now `throwSyncFailureAnswer` answers a failed fetch with 403, 502 or 503, and it is a
      500 only if the error is of none of these kinds. Since the sync runs in the background, the
      job gets the message of that answer, and no status code.
- [x] **The sync also waits after the last page.** The delay follows every page.

      Done when:
      - the sync waits only before another request, and a unit test shows it.

      Now the only wait is before a call that needs it, so none follows the last page.
- [x] **A Kraken error during a sync looks like "no orders".** Kraken answers HTTP 200 with an
      `error` array, ccxt 4.5.96 returns that as a success, and `fetchClosedOrders` makes an
      empty list of it. The sync ends there and reports success, with the pages it had. A
      failed load of the markets is just as quiet.

      Done when:
      - every call of a sync, the loading of the markets included, fails on a non-empty
        `error` array, using the key check's own code;
      - a unit test covers an error on the first page, on a later page and on the markets.

      Now every answer goes through `throwIfRefused`. A failure fails the whole sync, but a
      page refused for the rate limit is first asked for again.
- [x] **A dropped connection inside a compressed answer hangs the sync.** ccxt reads the body
      through a decompressor that never learns the connection is gone, and the timeout has been
      cleared by then. Seen offline with gzip: the call neither returns nor fails. No uncaught
      exception appeared, although the comment on `withStrictAnswers` says one stops the
      process. The key check asks for uncompressed answers; the sync does not.

      Done when:
      - every call of a sync sends `Accept-Encoding: identity`, as the key check does;
      - a connection lost while an answer is read counts as a network error;
      - a unit test covers both, and the comment on `withStrictAnswers` says what happens.

      Now the whole sync, markets included, runs in the key check's `withStrictAnswers`.
- [x] **The raw closed-orders call does not load the markets the parser needs.** Without them
      ccxt's parser gives Kraken's pair name (`XBTEUR`) as the symbol, which the mapper
      refuses. `BaseExchange.loadMarkets` cannot be relied on: it returns a failure as a value
      instead of throwing.

      Done when:
      - the sync loads the markets before it parses an order, and fails if that fails;
      - a unit test covers a failed load.

      Now the sync loads the markets first, with ccxt's own call, and a failure ends it.
- [x] **A cancelled order with no fill is stored as fully filled.** The mapper takes
      `filled || amount`, so a `filled` of 0 becomes the ordered amount.

      Done when:
      - a `filled` of 0 is stored as 0, and a unit test covers a cancelled order with no fill.

      Now amounts are stored as reported, 0 included, and never guessed. A price that is an
      offset is not stored (see the entry on trailing orders below).
- [x] **A cancelled market order with no fill fails the whole sync.** It has no price (none
      was ordered and there is no average), ccxt leaves `price` and `cost` undefined, and the
      database requires both, so no order of the batch is saved.

      Done when:
      - such an order does not stop the others from being saved, and a unit test covers it.

      Now it is left out and logged, as it has no price to store; the others are saved.
- [ ] **An order type other than limit or market is stored as MARKET without notice.** ccxt
      passes `trailing-stop`, `iceberg` and `settle-position` through, the mapper finds no
      match, and the database's default applies. ccxt also turns the stop-loss and
      take-profit types into `market` or `limit`; only `info.descr.ordertype` keeps them.

      Done when:
      - until the schema changes, each such case is logged with the order's id and type, and a
        unit test covers it;
      - the schema holds Kraken's order types, and each order is stored with its own.

      Parked: needs a schema change. Logged meanwhile, but not a type ccxt calls market or limit.
- [x] **One order the mapper cannot map fails the whole sync.** An unknown pair, for example,
      makes `getTickerSymbols` throw.

      Done when:
      - such an order is left out, its id and the reason are logged, and the rest is saved;
      - a unit test covers it.

      Now the mapper refuses it with an `UnmappableOrderError`, which the sync logs and passes.
- [x] **The sync sends times with fractions of a second.** `start` and `end` are
      `getTime() / 1000`, and Kraken's `start` is exclusive, so RANGE can drop an order at its
      first second.

      Done when:
      - `start` and `end` are whole seconds, and an order closed in the first or last second
        of a RANGE is included;
      - unit tests check the values sent.

      Now `start` is rounded down, less 1 second, and `end` up; RANGE goes by close time only.
- [x] **The sync logs the whole ccxt error.** Both `catchError` blocks pass the error object
      to the logger, with whatever it holds of the request and the answer.

      Done when:
      - for a ccxt error and for any failed fetch, the log names the class and code, as the key
        check's does, and not the text; a mapper or database error is logged with its message
        and stack, to find the fault;
      - a unit test covers it.

      Now a failed fetch logs only classes and codes. Since 2026-12-26 a mapper or database error does
      too, with its stack, as its text can quote amounts.
- [x] **A trailing order's offset is stored as its price.** Kraken describes the price of a
      `trailing-stop` or `trailing-stop-limit` order as an offset from the market, such as
      `+50.0` or `+5.0000%`. ccxt makes the plain number 50 of the first and gives it as the
      order's price, so an order filled at 99.5 can be stored with price 50. ccxt calls a
      `trailing-stop-limit` simply `limit`, so nothing shows in the log.

      Done when:
      - an offset, absolute or in percent, is never stored as a price: an order with a fill
        gets its average fill price, and one with no fill is left out and logged;
      - limit and market orders with an ordinary price get the same price as before; a filled
        order of a type with no match, such as `iceberg`, now gets its average fill price;
      - unit tests with ccxt's own parser cover both types, filled, partly filled and
        cancelled with no fill, and a limit and a market order.

      Now the mapper reads Kraken's raw `descr` to recognise an offset, and never stores it.
- [x] **A filled order on a pair Kraken no longer lists is left out.** ccxt gives such a pair's
      name (`EOSEUR`) as the symbol, which the mapper refuses. Its own fallback for delisted pairs
      never runs, and splits by length (`MATI/CEUR`). Seen only offline: it is not known whether
      Kraken leaves a delisted pair out of `AssetPairs` and still returns its orders.

      Done when:
      - the base and quote of an unlisted pair are found from the currencies already known, and
        the order is left out and logged if the split is in doubt;
      - unit tests cover a filled order on an unlisted pair, stored and left out.

      Now `resolveUnlistedPair` gives ccxt's parser the two currencies if both are known and no
      other split is possible, or the order is left out. So a pair whose base neither Kraken's
      list nor ccxt's table has is left out, as is every pair quoted in PYUSD or RLUSD. A wrong
      split stays possible, with nothing in the log: if the real quote currency is not known as
      one, a pair of an unknown `AN` with `TUSD` is stored as `ANT/USD`.
- [x] **One order that ccxt cannot parse fails the whole sync.** Its parser throws on a price such
      as `#5.0`, and `parseOrders` then gives nothing of the page. Seen only offline (see Check).

      Done when:
      - such an order is left out, its id and the class of the error are logged, and the rest is
        saved, in the same order as before;
      - a fault in the code still fails the sync;
      - unit tests cover both.

      Now the sync parses the orders of a page one at a time, and leaves one out only for a
      `SyntaxError`, which ccxt's parser throws for a text that is not a number.
- [x] **A 429 that is not JSON is answered 502, with no retry.** `withStrictAnswers` took it for a
      page that is not from the API. No such answer from Kraken has been seen.

      Done when:
      - it counts as a rate limit: it is retried, and then answered 503;
      - the key check still answers 502 to it, and unit tests cover both.

      Now `withStrictAnswers` throws ccxt's `RateLimitExceeded` for it.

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

      The check tried here has been replaced since: see "Kraken key check from the key's own list
      of permissions" under Build.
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
- [x] **Try the Binance key check with two real keys** (by hand, not in CI). One with only
      "Enable Reading", which must be accepted; one with more permissions on, which must be
      refused, naming them. The check reads the fields of Binance's `apiRestrictions` answer,
      taken from Binance's docs and never seen in a real answer, and refuses a key if one is
      missing or is not true or false. So a wrong field name would refuse every key.

      Done 2026-12-25. The read-only key was accepted, so the real answer holds all nine
      fields that must be off, each `false`, and `enableReading` `true`. A key with "Enable
      Spot & Margin Trading" and "Enable Withdrawals" on was refused, naming exactly those two.
      Nothing was logged for it, as the check makes one call and it went through; the log now
      names each permission it reads, with what Binance said.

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
- [x] **Does Kraken honour `start`, `end` and `ofs`** the way the order sync assumes, and does
      the last, short page end the loop?
      Kraken's docs for ClosedOrders (docs.kraken.com/api/docs/rest-api/get-closed-orders,
      read 2026-12-23):
      - 50 results at a time, most recent first;
      - `start` is exclusive and `end` inclusive; each is a unix timestamp or an order id;
      - `closetime` is `open`, `close` or `both` (the default). `both` asks for
        `start < opentm` and `closetm <= end`; `open` uses `opentm` only, `close` uses
        `closetm` only;
      - `ofs` is deprecated in favour of `with_cursor` and `cursor`;
      - `count` is not the total and must not be used to plan requests;
      - the next cursor is `result.cursor.next`, and its absence means the last page.

      So a short page is not how the docs mark the end. What to change is under Fix,
      "Kraken order sync".
- [x] **Try cursor paging by hand** (not in CI), once, with a real key that has more than 50
      closed orders: every order comes back once, and the last answer has no next cursor.
      Does Kraken accept 0 as `start`, which an ALL sync sends? Record the outcome here.

      Done 2026-12-25. An ALL sync (start 0) of a real key read 13 pages by cursor and saved
      616 orders. A RANGE sync of November 2026 worked too. Each page after the first ones took
      about 6 seconds, the pace set for a Starter key (see "Profit and loss"
      under Build).
- [ ] **Try trailing orders by hand** (not in CI), with a real key that has closed
      `trailing-stop` and `trailing-stop-limit` orders. How does Kraken report their prices in
      ClosedOrders (`descr.price`, `descr.price2`, `limitprice`, `price`)? Does it ever leave
      out both `limitprice` and `price` on an order whose `descr.price` and `descr.price2` are
      both in percent, such as a `trailing-stop-limit`? ccxt's parser then throws, whatever the
      order type, and the order is left out and logged (seen only offline, with made-up orders).
      It also throws, filled or not, on an order of any type whose `descr.price` starts with
      `#` and is not in percent, and on a stop-loss or take-profit type, `-limit` or not, whose
      `descr.price2` is in percent or starts with `#` (also only offline). Does Kraken report
      closed orders that way? Record the outcome here.
- [x] **Does the migration history match the schema?** Yes. On 2026-12-25 `prisma migrate deploy`
      on an empty database, then `prisma migrate diff` against the schema, found no difference.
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

### Profit and loss (from December 2026)

The goal: show each user the profit or loss on what they sold, on what they still hold, and the
income from rewards. That needs every trade, deposit, withdrawal and reward, not only orders.
These items come first; the next ones are added here when these are done. Those marked "schema" all
change `schema.prisma`, `OrderService.syncOrders` and `architecture.md`.

- [x] **The order sync runs in the background (schema).** Today it runs inside the HTTP request.
      A long sync can outlast the timeout of a client or a proxy, and the user then sees a
      failure and no result although the sync goes on. Two syncs of one key at the same time
      also share the exchange's rate limit, so each can push the other over it.

      It runs inside the API's own process, with a row in the database for its state: no queue,
      no way to cancel it, no list of past syncs. A sync that a restart cuts short is started
      again by the user. As first built, nothing was half-saved, as a sync saved everything or
      nothing (see the end of this item).

      How it recovers (decided 2026-12-25, after a first version that failed every running sync at
      each start of the API): a sync is dead when the `updatedAt` of its job's row is older than a
      limit. Each step that the job records moves it, so one check serves every case, and a live sync
      is never taken for a dead one because another copy of the API starts. Not chosen: a separate "alive" signal,
      which a sync that hangs would still send; and a check every minute, which adds a background
      task for rows that block nothing.

      A rare case is left. The database fails at the end of a sync, the API stays up, and nobody
      asks for that job. Its row then says `RUNNING` until the key is synced again, the job is
      asked for, or the API restarts. It blocks nothing. If it ever matters, run the same check on
      a timer.

      Done when:
      - `POST /order/sync` makes the checks it makes today (the body, the key's owner, the key at
        the exchange), with the same answers when one fails, then answers 202 with
        `{ "jobId": … }` and does not wait for the orders;
      - `GET /order/sync/:jobId` gives the state (`RUNNING`, `DONE` or `FAILED`), when it started
        and ended, the pages read so far, how many orders were saved and skipped, and the
        orders not saved, each with its reason, and the message if it failed;
      - a job of another user, or one that does not exist, answers 404;
      - a second sync of a key whose sync is running answers 409 with the running job's id, before
        any call to the exchange; of two requests at the same moment, one starts. When a request
        fails before its 202 (the key check refuses the key, say), no running job is left behind
        and the key can be synced again at once;
      - a sync that fails ends as `FAILED` with the message that the request would have answered
        until now ("Internal server error" for an unexpected fault). It never holds the exchange's
        own text, and no failure stops the app;
      - the job's row has an `updatedAt`, which moves with each page read;
      - one check turns a `RUNNING` job into `FAILED`, with a message to start it again, when its
        `updatedAt` is older than the limit. The limit is a setting in seconds, 120 if not set;
      - the check runs for a key when a sync of it is asked for, before the 409 is decided; for a
        job when its state is asked for; and for all jobs once per start of the HTTP API, one limit
        after the start, as a job that died just before a quick restart is not old enough earlier.
        Nothing is marked at the start itself, and the command-line entry does not run the check;
      - the orders and the job's `DONE` are saved in one transaction: both or neither. If the job is
        no longer `RUNNING`, nothing is saved;
      - tests show each recovery: a dead job is replaced by a new sync with no restart; a live job is
        left alone when a second copy of the API starts; if the database fails in the last save, no
        order is stored; a sync that was marked as failed and then goes on saves nothing;
      - unit tests cover each point above, an end-to-end test covers a sync from 202 to `DONE`
        with the exchange stubbed, and `README.md` and `.claude/docs/architecture.md` describe
        the new flow and answers.

      Now `OrderSyncJobService` runs the sync, and its `failDeadJobs` ends a job that is dead. Since
      2026-12-26 a sync saves page by page, so what it saved before a failure stays.
- [x] **Kraken history calls go at full speed until Kraken refuses one.** The sync waits about 6
      seconds between pages, because it assumes the slowest tier (Starter) and that a page
      costs 2 points. A real key took 80 `ClosedOrders` calls in 13.5 seconds with no refusal
      (measured 2026-12-25), more than the published limits allow. The trades and the ledger,
      which come later, will need the same pacing. Not chosen: measuring each key's tier when it
      is added. It goes over the limit on purpose, and the answer goes stale when the tier changes.

      Done when:
      - `KrakenPacer` paces any private history call, each at its own cost in
        `KRAKEN_CALL_COSTS`, not only `ClosedOrders`;
      - it does not wait before a call until Kraken refuses one for its rate limit; after that it
        keeps to the Starter pace for the rest of the sync;
      - the limits on retries stay: 2 for a page, 4 for a sync;
      - no call is added to `KRAKEN_CALLS` or `KRAKEN_CALL_COSTS`, which hold only calls the app
        makes: the tests use calls already there, such as `Ledgers`;
      - unit tests cover a sync with no refusal and no wait, one that slows down after a refusal,
        and retries that run out; `README.md` gives the new speed.

      Now `KrakenPacer` waits only after a refusal, and takes the name of the call to pace.
- [x] **Tables for trades, transfers and exchange rates (schema).** Orders alone cannot give profit
      and loss: an order can be filled by several trades, and deposits, withdrawals and rewards
      are not orders. This item makes the tables; it fills none of them.

      Done when:
      - **`Trade`** holds the user, the access key and the exchange (both empty for a trade entered
        by hand), the exchange's trade id (one we make for a trade entered by hand) and order id
        (may be empty), the symbol, base and quote, the side, price, amount and cost, the fee and
        its coin, the time, the source (the exchange's trades, its ledger, or by hand), a link to
        a trade it may duplicate, and the raw answer. It is unique per user, exchange, symbol
        and trade id;
      - **`Transfer`** holds the user, the access key, the exchange and its id for the movement, the
        kind (deposit, withdrawal, reward, internal or other), the coin and the exchange's own
        name for it, the amount (negative when it leaves the account) and fee, the time, the
        transaction id if there is one, the cost as corrected by the user, a link to the matching transfer, and the raw answer. It is
        unique per user, exchange, kind and id. It has no column for a wallet address, and a
        comment in the schema says that the raw answer must be stored without any;
      - **`FxRate`** holds how many USD one unit of a currency was worth, one row per currency, day
        and source;
      - amounts and prices in the new tables and in `Price` (volume too) are `Decimal(36,18)`,
        and their coin names and symbols are long enough for names such as `1MBABYDOGE`;
      - **`Order`** gets the exchange: set by the sync, filled for stored orders from their access
        key, and empty for those entered by hand. An exchange's order id is unique per user and
        exchange. Orders entered by hand keep today's rule: the same order id twice is refused,
        any number without one are fine. PostgreSQL takes two empty exchanges as different, so
        this needs a second unique index, only for rows without an exchange, written by hand in
        the migration (Prisma's comparison below ignores it). Both answer a duplicate as today,
        "orderId already exists";
      - the sync skips an order stored for the same user and exchange, and, as today, one that the
        user entered by hand with the exchange's order id;
      - deleting an access key's row leaves its orders, trades and transfers, without the key.
        Deleting a user still deletes them all;
      - **`Price`** gets the length of its candle, part of its unique key. Stored prices become
        1-minute ones, and the price command still stores 1-minute candles;
      - the migration is run by hand on a database that holds orders and prices, all are still
        there after it, and the pull request says so. After `prisma migrate deploy`,
        `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --exit-code`
        finds no difference;
      - the data model in `.claude/docs/architecture.md` is updated.

      Done 2026-12-25: tried on a database with 29 orders and 24 prices, all kept unchanged. Since
      2026-12-26 the order sync fills `Trade` and `Transfer`; nothing fills `FxRate` yet.
- [x] **Kraken key check from the key's own list of permissions.** Profit and loss needs the ledger
      (deposits, withdrawals and rewards), but today's check refuses a key with "Query ledger
      entries". It also tests only some permissions, by making calls that Kraken must deny. Kraken's
      `GetApiKeyInfo` needs no permission and lists the names of those that are on. Tried with a real
      key on 2026-12-25: the list follows a change to the key at once.

      The promise to users becomes: the app reads your history (trades, deposits, withdrawals and
      rewards), and a key that can trade, withdraw or move funds is refused.

      | Name in the list | In Kraken's words | Rule |
      | --- | --- | --- |
      | `query-closed-trades` | Query closed orders & trades | must be on |
      | `query-ledger` | Query ledger entries | may be on |
      | `query-open-trades` | Query open orders & trades | may be on |
      | `export-data` | Export data | may be on |
      | `create-ws-token` | WebSocket interface | may be on |
      | `query-funds` | Query Funds | refused |
      | `add-funds` | Deposit | refused |
      | `withdraw-funds` | Withdraw | refused |
      | `earn-funds` | Earn | refused |
      | `modify-trades` | Create & modify orders | refused |
      | `close-trades` | Cancel & close orders | refused |
      | `add-withdraw-address` | Add withdrawal addresses | refused |
      | `update-withdraw-address` | Update withdrawal addresses | refused |
      | any other name | the name itself | refused |

      Done when:
      - the check makes two calls: `ClosedOrders`, as today, which proves that the key works, then
        `GetApiKeyInfo`. The four calls that had to be denied are gone, and `KRAKEN_CALLS` and
        `KRAKEN_CALL_COSTS` hold only the calls that the app still makes;
      - the rules are those of the table, for a new key and before each sync. A 403 names every
        permission to turn off, in Kraken's words;
      - no answer to `GetApiKeyInfo`, or one without a list of names, answers 502 as an exchange
        that cannot be reached: the key is not saved, and a sync fetches nothing. The app never
        falls back on accepting the key;
      - a key without "Query ledger entries" is accepted and its orders sync. The ledger is needed
        only for profit and loss, which will ask for it;
      - nothing else in the answer (the key, its name, the IBAN, the IP allow-list) is stored,
        logged or sent to the user;
      - the Binance and Bitstamp checks give the same results as before;
      - unit tests cover every row of the table, several refused names at once, an unknown name, an
        empty list and an answer that makes no sense;
      - `README.md` gives the new promise and permissions, and says that a key stored earlier can be
        refused at its next sync, because Deposit, Earn and the withdrawal addresses were not tested
        before. This file's "Ideas" and "Exchange keys" are brought in line.

      Now the check reads that list after the closed orders, and refuses any name not allowed.
- [x] **Kraken trades and ledger sync (schema).** Fills `Trade` and `Transfer`, which profit and loss is
      worked out from. The ledger has what trades alone lack: deposits, withdrawals, rewards, "Buy
      Crypto" purchases, and the coin a fee was really paid in.

      Decided 2026-12-26: rows are saved page by page. An account with 100,000 trades has about
      4,000 ledger pages, over 6 hours at Kraken's slowest pace, so a failure must not lose what was
      read. Kraken sends the newest rows first, so "the newest stored row" does not say what is
      missing; the progress rows do. Not chosen: saving each kind of data whole, in one transaction.

      One rule for every sync: it reads orders, trades and the ledger, all in the same way. The mode
      only decides the period:

      | Mode | Reads |
      | --- | --- |
      | `ALL` | everything, from the start until now |
      | `RECENT` | everything, from the start until now, that no sync has read yet |
      | `RANGE` | the period given |

      How the tables relate:

      | Table | Holds | Related to |
      | --- | --- | --- |
      | `OrderSyncJob` | one run of a sync | the access key |
      | `SyncProgress` | how far one run has got with one period of one part (`ORDERS`, `TRADES` or `LEDGER`) | `OrderSyncJob`: a run has one row for each period of each part that it began to read |
      | `LedgerEntry` | Kraken's ledger rows, as received | its `Trade` or `Transfer`, by foreign key; the rows of one event share a `refid` |
      | `Trade` | one execution | `Order`, by user, exchange and the exchange's order id: an order has none, one or several trades |
      | `Transfer` | one movement of a coin that is not a trade | the ledger row that it was built from |
      | `Order` | one order, for display | `Trade`, as above |

      Every table has an id of its own. An exchange's id is only unique together with the exchange, so
      every key and every search that uses one includes the exchange and the user. A trade finds its
      order that way and not by foreign key, as it can be stored before its order, or without one.

      Done when:
      - `POST /order/sync` reads three parts one after another in one job: orders, trades, ledger. One
        end time, fixed at the start, is used for all three. A part that fails ends the job as
        `FAILED` with a message that names the part, and what was saved before it stays;
      - **`SyncProgress`** holds the part, the start and end of the period, and how far back the reading has
        got. What lies between that time and the end is stored. Each page is saved in one
        transaction with its progress and the job's `updatedAt`, and only while the job is `RUNNING`.
        Orders are saved this way too, in place of all at once;
      - `RECENT` reads the periods that the progress rows of the key do not cover, part by part. So it goes on
        where a failed sync of any mode stopped, and fills what lies before a `RANGE`;
      - an order that a sync stores has all its trades after it, also those made before the period.
        Kraken gives each order the ids of its trades, and the ones not stored are asked for by id
        (`QueryTrades`, up to 20 in a call);
      - **`LedgerEntry`** is unique per user, exchange and Kraken's id. Trades and transfers are built from
        it in batches after the ledger of a sync is read. A row that is not built yet can be told apart, so
        a build that stops goes on at the next sync, and building twice changes nothing. What an event
        gives depends only on its stored rows, not on the order in which they came: if a late one comes,
        what the ledger gave for the event is taken back, and all its rows are judged together;
      - a trade in both `TradesHistory` and the ledger is stored once, and the ledger sets its fee and
        fee coin;
      - a key without "Query ledger entries" syncs orders and trades. The job is `DONE` and says that
        the ledger was left out;
      - `GET /order/sync/:jobId` gives the part being read and how many trades and ledger rows were
        saved. Margin trades in `TradesHistory` are left out and counted. In the ledger, each `margin`,
        `rollover` or `settled` row becomes a transfer of the kind OTHER, linked to its row, by its type
        alone, and a group of `trade` rows always follows the rule for a trade;
      - no more than one page, or one batch, is held in memory;
      - tests cover each mode for each part, each ledger rule, rows of one event on two pages, a stop in the middle of a
        period and of a build with the sync after it, a job marked as failed that goes on (it saves
        nothing more), and a sync that reads the same rows twice;
      - `README.md` describes the sync, and `.claude/docs/architecture.md` the tables and how they
        relate, with a diagram.

      Now `syncPart` reads every part and mode in one way, page by page, and `buildFromLedger` makes the
      trades and transfers. Left for later: sharing a dust sweep between its coins by market value.

- [ ] **Prices and exchange rates.** Profit and loss is shown in the user's base currency, so what
      was paid or received in anything else needs a price at that moment. `Price` and `FxRate` exist, but
      nothing fills them with what the user's history needs. The setting `base_currency` exists (USD
      at sign-up), and no endpoint changes it.

      Prices and rates are stored, not converted amounts. Once stored, they are never changed or
      deleted, so the same trade always converts to the same amount, also after the user changes the base
      currency and changes it back. Not chosen: a copy of every amount in every currency, as each copy would
      have to be kept right.

      What needs a price or a rate:
      - every `Transfer` of the kind `DEPOSIT`, `REWARD` or `OTHER`. A withdrawal and its fee leave at what the
        coins cost, and `INTERNAL` rows change nothing, so they need none;
      - a trade with the base currency on neither side. Its quote side is valued, and the rest follows from the
        trade's own price. With the base currency on one side, the value is exact already;
      - a fee in a coin that is on neither side of its trade. `KFEE` is worth 0.01 USD.

      Where the price of a coin comes from (decided 2026-12-26). It is the `close` of the 1-minute candle
      of the event's own minute, from the first of these that had a trade in that minute:
      1. the market of the coin against the base currency (`BTC/EUR`) at Bitstamp;
      2. the same at Binance;
      3. in two steps through USD: the coin against USD at Bitstamp, or else against USDT at Binance, then
         USD to the base currency. Example: 1 ETH is 2,500 USD and 1 CHF is 1.25 USD, so 1 ETH is
         2,000 CHF.

      If none had a trade in that minute, the last price before it is used, from Binance's USDT market and, if
      it is not there, from Bitstamp's USD market: a candle without a trade (volume 0) repeats the last price, and
      if there is no candle, the last one of the 7 days before counts. One USDT always counts as one USD.

      This is the logic of the price command: a direct market first, USD in between as the fallback, Bitstamp
      before Binance. New are the USDT market, for coins that Bitstamp does not list, and the look at whether there was
      a trade. The command looks at the quote coins of orders only; the service looks at trades and transfers.

      Currencies: the European Central Bank's daily rates (its data API needs no key). `usdRate` is the bank's USD
      rate divided by its rate for the currency, and for EUR the USD rate itself. A day's rate is
      fetched when that day (UTC) is over, as the bank publishes in the afternoon. A weekend day or a
      holiday then gets a row of its own with the last earlier rate. Every currency that the bank lists is
      a currency, not only those of `FiatCurrency`. With BTC as the base currency, an amount in a currency is
      valued with the candle of `BTC/<currency>`, in the same order as above.

      Measured on random minutes since 2021: two steps through USDT differ from Binance's `BTC/EUR` price by 0.2% in
      the median and about 2% at most. A daily closing price differs from the minute's by 0.8% in the median
      and 12% at most, so it is not used for coins. Bitstamp's USD price of `BTC` is within 0.4% of Binance's
      USDT price. Small markets are often quiet: 86% of the minutes of `POL/EUR` at Binance had no trade.

      Filling prices is a service of its own, apart from the sync: it finds the events of a user that lack
      a price or a rate, fetches those and stores them. Three callers use it: the price command, the sync
      job after it is marked `DONE`, and the change of the base currency. If it fails, the sync stays
      `DONE`, what was stored stays, and the next run finds the gaps that are left. So it needs no table
      of its own for its state.

      Two faults of the price command are fixed with it, both found 2026-12-26:
      - going backwards without `--targetPages` it never ends at Binance, which answers a time before the
        market's first candle with the first candles again;
      - it stores the newest candle before its minute is over, and never corrects it.

      Done when:
      - the service fills what is missing for one user, and a run right after it fetches no price or rate again that
        is stored. Two runs at the same time store each one once;
      - the sync has no price code apart from starting the service once its job is `DONE`; an error in the
        service is logged and changes neither the job nor its answer;
      - `prices-handler` gets a task that runs the service for every user, and asks for no exchange and no start date. Its
        present task works as before, without the two faults;
      - a candle is stored only when its minute is over, and counts for an event only if its time is the event's
        minute (ccxt gives the next candle when the minute has none), except for the last price before it;
      - a market that Binance no longer trades still gives its old prices. After Binance's last `MATIC` price, `MATIC`
        keeps it until the first `POL` price, and takes the price of `POL` from then on, as Kraken swapped them
        1 to 1;
      - an event for which no price exists gets no made-up value and does not stop the others. The run logs and
        returns how many there are, with their ids;
      - if a source cannot be reached, refuses, or its markets cannot be loaded, the events that need it are left
        for the next run: this is not a missing price, and no later source takes its place;
      - an endpoint changes the base currency of the signed-in user: USD, EUR, GBP, CHF, JPY or BTC, and
        anything else answers 400. It saves the setting and answers at once, and the service runs after it;
      - it stays within the limits of both exchanges. The Binance client waits about 1.2 seconds per candle call
        today, made for calls with a user's key; the service may go faster, so that 1,000 prices take a few minutes;
      - tests, with the exchanges and the bank mocked, cover each way to a price, a quiet minute, a minute without a
        candle, a weekend, today's rate, a coin without a price, a source that fails with the run after it, each kind
        of base currency (USD, another currency, BTC), and both faults of the command;
      - `README.md` describes the command and the setting, and `.claude/docs/architecture.md` the service.

### Other exchanges and the interface

- [ ] **Binance order sync.** `BinanceExchange.withSyncSession` throws "Implementation missing".
      Open question first: Binance's `allOrders` and `myTrades` need a symbol on every call,
      so a sync must know which markets the user traded. Decide how (every market with the
      user's assets, a list the user gives, or another source) before building.

      Done when:
      - `POST /order/sync` with a Binance key saves the user's orders, with the same
        duplicate handling, fee and status mapping as Kraken;
      - it stays within Binance's request-weight limits;
      - unit tests with ccxt mocked cover paging and a market with no orders.
- [ ] **Bitstamp order sync.** `BitstampExchange` has no `withSyncSession` of its own. ccxt has no order
      history for Bitstamp (`fetchOrders` and `fetchClosedOrders` are undefined); it has the
      user's trades (`fetchMyTrades`, through `user_transactions`). Decided: the trades are
      stored as trades (see "Profit and loss") and the orders are rebuilt from them.

      Done when:
      - `POST /order/sync` with a Bitstamp key saves the user's history, as decided;
      - unit tests with ccxt mocked cover paging and an empty history.

- [ ] **Plan the user interface from scratch.** The app has no real user interface yet. The
      Handlebars pages in `apps/api/views` (a sign-in page, an index page, a header) are
      leftovers, not a starting point. Plan the whole interface before building any of it:
      who uses it, the screens, the framework, where it lives in the repository, how it signs
      in, and how it talks to the API.

      The plan must cover these, found while building the key checks and the Kraken sync:
      - **Adding a key is slow.** Before a key is stored, the API makes test calls to the
        exchange. Worked out from the code, not timed: Binance about 1 second, Kraken about
        4 seconds (two calls, with 3 seconds between them), Bitstamp about 22 to 25 seconds. If
        the exchange answers slowly, it can take up to about 23 seconds for Kraken (10 for each
        call) and 2.5 minutes for Bitstamp. The screen must show
        that the check is running, say it can take up to half a minute, and stop a second
        click.
      - **A sync is slower still.** The same key check runs before every sync, inside the
        request. The orders, trades and ledger are then fetched in the background (see "Profit and
        loss"): at Kraken's slowest pace the orders alone take about 40 seconds for 500 and about 5
        minutes for 2,500, and a large ledger takes hours. The screen shows the state of the job.
      - **Timeouts.** The API sets none, so the limit is whatever sits in front of it. A proxy
        or load balancer often stops a request after 60 seconds, and the interface's own HTTP
        client has a timeout too. Either set both to at least 3 minutes, or run the key check
        as a background job too. Deciding this is part of the plan; it changes the API too.
      - **Errors the user can act on.** 403 means the key or one of its permissions is wrong:
        show the API's message, which names the permissions to change and points to the
        README section "Exchange key permissions". 502 means the exchange could not be
        reached: offer to try again; the key was not refused. 503 means the exchange's rate
        limit: ask the user to wait a minute. A sync that fails after it has started gives no
        such code: its job is `FAILED`, and the screen shows the job's message.
      - **Which permissions to turn on.** Show, beside the form for adding a key, the same
        per-exchange list as the README section "Exchange key permissions".

      Done when:
      - a written plan in the repository covers the users, the screens, the framework and
        where the code lives, sign-in, and each point above;
      - the plan says whether the key check moves to a background job, how the interface
        follows a job's progress, and the API changes that needs;
      - the plan is turned into Build items in this file, each with a "Done when" list.

## Ideas

None at the moment.
