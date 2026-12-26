# Roadmap

What needs fixing, what gets upgraded next, and what we want to build. Only open work is here.

- An item is a few lines. A longer design gets its own file in `docs/roadmap/`, and the item links to it.
- The pull request that finishes an item removes it from this file and deletes its design file. What
  stays true goes into `README.md` or `.claude/docs/`: how it works, and why a decision was made. Work
  that is left over becomes an item of its own.
- What was finished, with its full text, is in the git history of this file.
- New ideas go at the bottom, under "Ideas", with one sentence on why.

## Fix

- [ ] **The Bitstamp credentials test no longer talks to Bitstamp.** It now checks only our own
      handling of an authentication error. Decide whether a separate, opt-in test against the
      real API is worth having.
- [ ] **The database pool no longer has Prisma 6's defaults.** `PrismaService` sets only the
      connection timeout on the pg adapter; everything else is the pg pool's default (at most
      10 connections, idle connections closed after 10 seconds, no maximum connection
      lifetime), which differs from Prisma 6. Choose the values and set them explicitly.
- [ ] **The static folder `apps/api/public` does not exist.** `nest-cli.json` copies it as an
      asset to `dist/public`, and `app.config.ts` serves static files from it with
      `useStaticAssets`. Create the folder, or drop both settings.
- [ ] **RabbitMQ is connected but unused.** The app starts the microservice and
      `EventsService` builds a client, but nothing sends or receives a message. Decide whether
      to keep it; if handlers are added, `connectMicroservice` needs `inheritAppConfig: true`
      for the global pipe and filter to apply to them.
- [ ] **Nothing is scheduled.** Both `@Cron` jobs are commented out, and `SchedulerService` and
      `PriceSchedulerService` inject services they never use. Remove them or switch them on.
- [ ] **An order type other than limit or market is stored as MARKET without notice.** ccxt
      passes `trailing-stop`, `iceberg` and `settle-position` through, the mapper finds no
      match, and the database's default applies. ccxt also turns the stop-loss and
      take-profit types into `market` or `limit`; only `info.descr.ordertype` keeps them.

      Done when:
      - until the schema changes, each such case is logged with the order's id and type, and a
        unit test covers it;
      - the schema holds Kraken's order types, and each order is stored with its own.

      Parked: needs a schema change. Logged meanwhile, but not a type ccxt calls market or limit.

## Check

- [ ] **Try the RabbitMQ packages against a real broker.** `amqplib` 2 and
      `amqp-connection-manager` 5 passed the checks, but no check connects to RabbitMQ.
- [ ] **Run the command-line entry.** `src/cli.ts` (nest-commander) is linted and type-checked
      but no test or CI job runs it. `nest-commander` 3.21 accepts NestJS 12, but its own
      dependency `@golevelup/nestjs-discovery` 7.0.3 declares NestJS `^11.1.21` as its peer.
- [ ] **Does the `-tp` option parse?** Run `cli:start -tp 2`: a two-letter option after one
      dash may be read as `-t -p`.
- [ ] **Which port does the app use when `APP_PORT` is unset?**
- [ ] **Try trailing orders by hand** (not in CI), with a real key that has closed
      `trailing-stop` and `trailing-stop-limit` orders. How does Kraken report their prices in
      ClosedOrders (`descr.price`, `descr.price2`, `limitprice`, `price`)? Does it ever leave
      out both `limitprice` and `price` on an order whose `descr.price` and `descr.price2` are
      both in percent, such as a `trailing-stop-limit`? ccxt's parser then throws, whatever the
      order type, and the order is left out and logged (seen only offline, with made-up orders).
      It also throws, filled or not, on an order of any type whose `descr.price` starts with
      `#` and is not in percent, and on a stop-loss or take-profit type, `-limit` or not, whose
      `descr.price2` is in percent or starts with `#` (also only offline). Does Kraken report
      closed orders that way? Record the outcome in `README.md` or beside the code.
- [ ] **Does Kraken still return the orders of a pair that is no longer in `AssetPairs`,** and under
      which name? The app handles such a pair (`kraken-unlisted-pair.ts`), but it was seen only offline.
- [ ] **Does anything connect to the socket.io gateway,** and does the JWT guard protect it?
      It allows any origin. Connect with no token and send `events`.

## Upgrade

New major versions, one pull request each.

- [ ] Prisma 8. Release candidates only so far: the `latest` tag points at `8.0.0-rc.42`.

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

### Profit and loss

The goal: show each user the profit or loss on what they sold, on what they still hold, and the
income from rewards. The orders, trades and ledger of Kraken are synced already. The next items are
added here when these are done.

- [ ] **Prices and exchange rates.** Fetch and store what is needed to show amounts in the user's base
      currency: 1-minute prices for coins, daily rates for currencies. Also an endpoint to change the
      base currency, and two faults of the price command. Design: [prices](docs/roadmap/prices.md).
- [ ] **Share a dust sweep between its coins by market value.** Kraken turns several small balances into
      one coin in a single event, and the ledger does not say which part of the received amount is for
      which coin. Until then, its rows are transfers of the kind `OTHER`. Needs the prices.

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
      stored as trades (in `Trade`) and the orders are rebuilt from them.

      Done when:
      - `POST /order/sync` with a Bitstamp key saves the user's history, as decided;
      - unit tests with ccxt mocked cover paging and an empty history.
- [ ] **Plan the user interface from scratch.** The app has no real user interface yet, and the
      Handlebars pages are leftovers. Plan all of it before building any. What the plan must cover:
      [user interface](docs/roadmap/user-interface.md).

## Ideas

None at the moment.
