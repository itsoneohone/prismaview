# PrismaView

PrismaView collects your crypto trades and price history from exchanges and keeps them in one
database, so you can analyse them in one place.

It is a NestJS API (`apps/api`) with PostgreSQL (through Prisma) and Redis, and it
talks to the exchanges through [ccxt](https://github.com/ccxt/ccxt).

- **Orders:** you add an exchange API key, then `POST /order/sync` copies your closed orders,
  your trades and the rows of your ledger into the database, in the background, and makes trades and
  transfers (deposits, withdrawals, rewards) of the ledger. Kraken works today;
  Binance and Bitstamp are listed but their order sync is not built. You can also add, change and
  delete orders by hand. For the permissions the key needs, see [Exchange key permissions](#exchange-key-permissions).
- **Prices:** the `prices-handler` command fetches 1-minute price candles for a market (for
  example `BTC/USD`) from Binance, Bitstamp or Kraken and saves them.
- **Accounts:** sign up and sign in with an email and a password. Apart from those and
  `GET /status`, every route needs the token sign-in returns, and each account sees only its
  own orders and keys.

How the code is put together, and the rules a change must respect, are in
`.claude/docs/architecture.md` and `.claude/docs/conventions.md`. Open work is in
[`ROADMAP.md`](ROADMAP.md), with the longer designs in [`docs/roadmap/`](docs/roadmap).

## Tools

The project pins its Node and pnpm versions in `mise.toml`. Install [mise](https://mise.jdx.dev), then run this in the repository to get them:

```bash
$ mise install
```

The Node version is named in two places, `mise.toml` and `.github/workflows/ci.yml` (`node-version` in both jobs); change both together. `engines` in `package.json` and the major version of `@types/node` follow it.

The pnpm version is named in two places too, `mise.toml` and `packageManager` in the root `package.json`; change both together.

## Installation

```bash
$ pnpm install

# generate the Prisma client of apps/api (into apps/api/src/generated/prisma, ignored by git)
$ pnpm --filter api exec prisma generate
```

The install does not generate the Prisma client. Run `prisma generate` after every install and after every change to `apps/api/prisma/schema.prisma`, before building, type-checking or testing `apps/api`.

The Prisma command-line tool (Prisma 7) no longer loads `.env` files. It reads the database address from the `DATABASE_URL` environment variable, through `apps/api/prisma.config.ts`. The `db:*` scripts load it with dotenv-cli; to run another prisma command by hand, load it the same way, for example:

```bash
$ pnpm --filter api exec dotenv -e .env -- prisma migrate status
```

With the pg driver adapter, `sslmode=require` in `DATABASE_URL` now verifies the server certificate and host name (Prisma 6 did not), so a server with a self-signed or otherwise untrusted certificate is refused; to keep such a connection working, use `sslmode=no-verify`, add `uselibpqcompat=true` to `sslmode=require` (no verification), or point `sslrootcert` at a file holding the server's root certificate (the host name is still checked).

## TypeScript (7 for the type check, 6 for the tools)

`apps/api` installs two TypeScript packages side by side:

- **TypeScript 7** (`typescript7` in `apps/api/package.json`, an alias of `typescript@7`) does the type check. It provides the `tsc` command, so `pnpm --filter api run types:check` (and CI, which calls that script) runs TypeScript 7; `pnpm --filter api exec tsc -v` prints its version.
- **TypeScript 6** (`typescript` in `apps/api/package.json`, an alias of Microsoft's `@typescript/typescript6`, which re-exports the TypeScript 6 compiler API) is what the tools load: typescript-eslint, ts-jest, the Nest CLI (`nest build`, `nest start`) and ts-node all `require("typescript")`. Its own command is `tsc6`.

Why: TypeScript 7.0 ships the `tsc` executable only, without the JavaScript compiler API those tools call. typescript-eslint supports TypeScript up to 6.0 only (its TypeScript 7 backend is experimental and needs 7.1 prereleases), ts-jest refuses TypeScript 7 and documents this side-by-side setup as the supported one, and the Nest CLI asks for TypeScript 6 until the API returns. The TypeScript 7 alias is deliberately not named `@typescript/native`: typescript-eslint declares an optional peer under that name that only 7.1 prereleases satisfy, so that name would print a peer warning on install. When the tools support TypeScript 7, drop the aliases and install `typescript@7` directly.

## Databases (PostgreSQL 19)

`apps/api/docker-compose.yml` runs two PostgreSQL 19 databases (image `postgres:19`): `dev-db` for development, which keeps its data in `apps/api/data/pg`, and `test-db` for the end-to-end tests, which keeps its data in `apps/api/data/pg-test`. CI runs its end-to-end job on `postgres:19` too, so developers and CI use the same version.

```bash
# start the development database and apply the migrations
$ pnpm --filter api run db:dev:up
$ pnpm --filter api run db:dev:migrate
```

### Moving from PostgreSQL 16 to 19

The project used PostgreSQL 16 before. **A data folder made by PostgreSQL 16 does not work with PostgreSQL 19**: the 19 server refuses to start on it. The data is not moved across: nothing is dumped or restored. Instead both databases are recreated empty and the migrations build the tables again, so anything you had in your local databases is lost. If you have pulled this change and still have folders from version 16, do the following once, in this order, from the repository root:

1. Stop and remove both database containers, so that nothing is writing to their data folders:

   ```bash
   $ pnpm --filter api run db:dev:rm
   $ pnpm --filter api run db:test:rm
   ```

2. Delete both data folders. On Linux the folders may belong to `root` or to the container's `postgres` user rather than to you (Docker creates them), so the command may need `sudo`:

   ```bash
   $ rm -rf apps/api/data/pg apps/api/data/pg-test
   # on Linux, if the above fails with "Permission denied"
   $ sudo rm -rf apps/api/data/pg apps/api/data/pg-test
   ```

3. Start both containers again. PostgreSQL 19 finds the folders empty and sets up the users, passwords and databases from `apps/api/.env`:

   ```bash
   $ pnpm --filter api run db:dev:up
   $ pnpm --filter api run db:test:up
   ```

4. Apply the migrations (this also generates the Prisma client):

   ```bash
   $ pnpm --filter api run db:dev:migrate
   $ pnpm --filter api run db:test:migrate
   ```

From version 18 on, the official `postgres` image keeps its data under `/var/lib/postgresql` instead of `/var/lib/postgresql/data`, so the compose file now mounts `apps/api/data/pg` and `apps/api/data/pg-test` at `/var/lib/postgresql`.

## Configuration

Copy `apps/api/.env.example` to `apps/api/.env` and fill it in. The app reads it at start, and
`docker-compose.yml` takes the database and Redis settings from it.

The app does not start unless `DATABASE_URL` and `REDIS_URL` are set. It needs no exchange
keys of its own: markets and price candles are public. A user's own keys, for the order sync,
are stored in the database when they add them through `POST /access-key` and the key check
accepts them (see "Exchange key permissions" below).

Set `JWT_SECRET` to a long random value. `APP_PORT` is the port the API listens on, and
`CACHE_TTL` how long cached responses live, in milliseconds.

`ORDER_SYNC_TIMEOUT` is how long an order sync may go without saving a page or a batch of what
it makes of the ledger, or looking up a batch of missing trades, before the app takes it for dead,
in whole seconds from 60 to 2147483. If it is not set, the app uses 120. With any other value it also uses 120, and logs a warning. See "This sync did not finish" below.

`ACCESS_KEY_ENCRYPTION_KEY` encrypts the exchange secrets users store with their access keys
(AES-256-GCM): the database holds only the encrypted form, and no response returns the secret.
It must be the base64 of 32 random bytes. Make one with:

```bash
$ openssl rand -base64 32
```

The app and the command-line entry (`cli:start`) refuse to start when it is missing or is not
32 bytes. Keep the key: secrets stored under one key cannot be read with another. For the
end-to-end tests, `apps/api/.env.test.example` has a made-up key.

Secrets stored as plain text before this change are not converted, and a key whose secret
cannot be read is refused when it syncs orders. Rebuild your local databases (remove the
container and its data folder, `apps/api/data/pg` or `apps/api/data/pg-test`, as in "Test
database user and password" below, then apply the migrations) and add your access keys again.

Start the local services (both databases, Redis and a Redis web view) from `apps/api`:

```bash
$ cd apps/api && docker-compose up -d
```

If you ran these services before RabbitMQ was removed (December 2026), run
`docker-compose up -d --remove-orphans` once: it also removes the old RabbitMQ container. The folder
`apps/api/data/rabbitmq` can then be deleted.

## Running the app

Run these from the repository root; they call the scripts of `apps/api/package.json`.

```bash
# development
$ pnpm --filter api run app:dev:start

# watch mode
$ pnpm --filter api run app:dev:watch

# production mode (build first, then start the built app)
$ pnpm --filter api run app:build
$ pnpm --filter api run app:prod:start
```

### Root scripts

The root `package.json` also has scripts that run a task of `turbo.json` in every package that defines it (today only `apps/api`):

| Root script        | Runs                         | In `apps/api`                  |
| ------------------ | ---------------------------- | ------------------------------ |
| `pnpm run build`     | `turbo run app:build`        | `nest build`                   |
| `pnpm run start:dev` | `turbo run app:dev:start`    | `nest start` (no watch)        |
| `pnpm run dev`       | `turbo run app:dev:start`    | `nest start` (no watch), same as `start:dev` |
| `pnpm run lint`      | `turbo run lint:check`       | ESLint, without fixing         |
| `pnpm run test`      | `turbo run test:run`         | the unit tests, once           |
| `pnpm run format`    | `prettier --write` on all `.ts`, `.tsx` and `.md` files (no turbo) | |

### Utility scripts

`apps/api/scripts/` holds scripts that are not part of the app. Run them from `apps/api`.

- `pnpm run kraken:rate-limit <accessKeyId> [ClosedOrders | TradesHistory | Ledgers]` measures
  what one read-only Kraken call costs on the key's rate-limit counter, and which tier the account
  is on. Stop the API server first: it shares the key's counter. Each run takes about two minutes,
  and nothing is written anywhere.
- `pnpm run kraken:ledger-sample <accessKeyId> [pages]` reads a sample of the key's Kraken ledger
  (the newest 20 pages of 50 rows, one page per row type, one page of KFEE rows) and prints how
  many rows there are of each kind, which kinds share a reference id, and the newest rows of each
  kind. The key needs "Query ledger entries". The rows hold amounts and balances, so look the
  output over before sharing it.
  With `--around <YYYY-MM-DD>` in place of `[pages]`, it prints every row from the day before
  that date to the day after, grouped by reference id, to see both halves of one event.
- `pnpm run kraken:key-info <accessKeyId>` prints the permission list Kraken gives for the key,
  with its query window and expiry. The key itself, its name, the IBAN and the IP allow-list in
  the same answer are never printed.

## Exchange key permissions

The app uses your exchange key only to read your history: trades, deposits, withdrawals and
rewards. Today it reads your closed orders, your trades and, if the key may, your ledger. A key that
is found able to trade, withdraw or move funds is refused. Make a key for this app alone, with only
the permissions named below turned on.

Add the key with `POST /access-key`, giving `name`, `key`, `secret` and `exchange` (`KRAKEN`,
`BINANCE` or `BITSTAMP`). The app checks the key at the exchange before saving it. It checks a
Kraken key again before each order sync, because you can change a key's permissions at any time.

Order sync works for Kraken only. You can add a Binance or Bitstamp key, but until their order
sync is built the app uses it for nothing except the check when you add it.

What the check can answer:

- **403, the key was not accepted:** the key or the secret is wrong, or the exchange refused
  the key for another reason.
- **403, the key cannot read your trades:** the message names the permission to turn on.
- **403, the key can do more than the app allows:** the message names each permission to
  turn off. For Bitstamp, it also names a permission if the exchange gave an answer that does
  not prove it is off.
- **502, "Could not reach the exchange to check the key. Try again.":** the app got no
  answer that tells it anything about your key, for example because the exchange is down or
  busy. Try again later. If it keeps happening, check that no other program uses this key. Each
  request to Kraken must carry a higher number (a nonce) than the key's last one, and another
  program can push that number ahead of the app's. If one does, make a new key for this app
  alone.
- **500, "The exchange refused the request the app sent to check the key. This is a fault in
  the app, not in your key.":** the exchange said the app's request was malformed. Nothing is
  wrong with the key; the server log names the exchange's answer (for Kraken, such as
  "EGeneral:Invalid arguments").

In all these cases a new key is not saved, and a sync fetches and saves nothing.

`POST /order/sync` takes the `accessKeyId` and a `syncMode`, which says what to fetch.
A sync reads your closed orders first, then your trades, then your ledger. Each mode does the same
for all three, and goes by the time an order was closed, a trade was made and a ledger row changed
your balance. It skips the orders, trades and ledger rows that are already stored from the same
exchange, and the orders that you entered by hand with the exchange's order id:

- **`ALL`:** every closed order, trade and ledger row that can be stored (see below), up to now, whatever
  was read before. Use it to repair gaps, or to get back orders that you deleted.
- **`RECENT`:** everything, from the start until now, that no sync of this key has read yet. So it
  also fetches what lies before or between the periods of earlier `RANGE` syncs, and goes on where
  a sync of any mode stopped. This is the one for every day, and for the first sync too.
- **`RANGE`:** the orders closed, the trades made and the ledger rows dated from `startDate` to
  `endDate`, both included.
  An order opened in that period but closed after it is not included. A date without a time means a whole day, UTC:
  `startDate` from the start of that day, `endDate` to the end of it. What lies in the future is
  not read: a period wholly in the future ends as `DONE` with nothing saved.

`ALL` and `RECENT` ignore `startDate` and `endDate`. "Now" is the time the sync started, for the
whole sync. An order closed after that, or a trade or ledger row after it, is left for the next one.

The app asks for the orders and the ledger rows 50 at a time and the trades 100 at a time,
the newest first, with no wait in between. If Kraken refuses a request because too many were made, the app waits about 9
seconds, tries again, and goes on at about 6 seconds a page until the sync ends. So a large account
can still take long.

**Each page is saved as soon as it is read**, together with how far back the sync has got. A sync
that fails or is stopped keeps what it saved, and the next `RECENT` reads only the rest. If the sync
was to bring back orders that you deleted, run it again in the same mode instead (for a `RANGE`, with
the same dates), as `RECENT` does not bring them back once their time is covered. The
progress belongs to the access key: a key that you delete and add again starts from nothing.

`RECENT` fills gaps in what was read. It does not bring back a synced order that you have deleted, with
these exceptions:

- **The order closed in the 5 minutes before a sync started.** An order can show up at Kraken
  shortly after it closed, so the next `RECENT` reads those minutes again.
- **You sync with another key of the same account.** Its first `RECENT` reads everything.
- **The order closed at the very time that a stopped sync had got back to.** `RECENT` goes on from
  that time, itself included.
- **A sync stopped while Kraken's pages did not come newest first.** The app then cannot tell how
  far the sync got, so the next `RECENT` reads that whole period again. The server's log says so.
- **The first `RECENT` after the update to this version of the app.** The orders stored earlier do
  not say what was read, so it reads everything once more, and skips what is stored. In the same
  way, the first `RECENT` after the update that added the trades, or the ledger, reads all of it.

`ALL` brings back every deleted order, and `RANGE` those closed in its period.

An order that cannot be stored, such as a cancelled market order with no fill, which has no price,
is left out. The state of the sync (see below) lists it under `notSaved` with its id and the
reason, and the server's log names it too. It is not remembered, so every sync that covers its period lists it again. Each one is a
kind of order that the app does not handle yet, and worth looking into.

An order that was filled can be left out too, so a real trade can be missing from your history:

- **Its pair is one that Kraken no longer lists.** The app then works out the two currencies from
  the pair's name. It stores the order only if both are currencies it knows and the name can be
  split in one way only. `EOSEUR` is stored as `EOS/EUR`; `EOSPYUSD` is left out, as it can end in
  USD or PYUSD. This is not certain: in a rare case, a pair quoted in a currency that the app does
  not know as a quote currency can be stored with the wrong two currencies, and nothing in the log
  shows it.
- **It holds a price or an amount that the app cannot read,** such as `#5.0`.

Kraken gives the price of a trailing order as an offset from the market, which is never stored as
the price. Such an order is stored with the average price it was filled at, and one with no fill
is left out.

An order can be filled by several trades. About the trades:

- **A trade names its order by the exchange's order id.** If the order closes after the period of the
  sync, the trade is stored without its order, which a later sync brings.
- **The orders of a `RANGE` have all their trades that can be stored, except an order opened before the
  period that was stored with another key or entered by hand:** it can lack the trades made before the
  period, which a `RECENT` reads. For any other order opened before the period, the
  app asks Kraken by id, at most 20 in one request, for its trades that are not stored yet. They do
  not count as read for that time, so a `RECENT` still reads it. The other modes do not need any of
  this: `ALL` reads the trades from the start, and after a `RECENT` the earlier ones have been read
  already.
- **Trades on margin in Kraken's list are left out,** and only counted. Their orders are stored, and what
  they cost is stored from the ledger (see below).
- **The coins have the app's own names:** `BTC` for Kraken's `XBT` and `XXBT`, `EUR` for `ZEUR`, `ETH`
  for `ETH2`. A coin in another wallet of Kraken, such as `ETH.F` or `MATIC04.S`, has the name of the
  coin. A name that the app does not know is stored as Kraken gives it.
- **The fee is the one in your ledger,** in the coin that it was really paid in. Until the ledger rows of
  the trade are there, it is the fee that Kraken lists with the trade, in the quote currency.
- **A trade that the app cannot read,** such as one of a pair that cannot be split (see above), or that
  Kraken does not return when asked by id, does not stop the sync. It is listed under `notSaved` like
  an order. For a pair that Kraken no longer lists, a trade can name it in an older form, such as
  `XICNXETH`, which the app does not split. So an order can be stored and its trade left out.
- **Two keys of the same account share their trades:** one that both read is stored once.

The ledger is Kraken's list of every change of your balance: trades, fees, deposits, withdrawals,
staking, instant buys. About its rows:

- **They are stored as Kraken gives them, of every type,** also one that the app does not know. Each
  changes the balance of one coin by its amount minus its fee. At the end of a sync the app makes trades
  and transfers of them (see below).
- **The coins have the app's own names,** as for the trades. Kraken's own name is stored too.
- **They hold no wallet address.** Only the fields that Kraken's ledger is known to have are stored.
- **A key without the permission "Query ledger entries" still syncs.** The ledger is left out, the
  sync ends as `DONE`, and its `message` says so. Nothing of the ledger counts as read, so once you turn
  the permission on, the next `RECENT` reads all of it.
- **A row that the app cannot read,** such as one without an amount, is listed under `notSaved`.
- **Two keys of the same account share the rows,** as with the trades. Each key reads the whole ledger
  once for itself.

At the end of each sync, the app makes trades and transfers of the ledger rows that it has not used yet,
also those of an earlier sync or of another key. The rows of one event share Kraken's reference id:

| Rows in the ledger | Become |
| --- | --- |
| `trade`, `spend` and `receive`, `adjustment`, `conversion` | one trade |
| `deposit`, `withdrawal` | a transfer `DEPOSIT` or `WITHDRAWAL` |
| `staking`, `reward`, `dividend`, `credit`, and any airdrop | a transfer `REWARD` |
| `transfer` to or from staking, an automatic allocation, a migration | a transfer `INTERNAL` |
| `transfer` for the delisting of a coin | transfers `INTERNAL` if you got as much of the new coin as you had of the old, else one trade |
| `margin`, `rollover`, `settled` | a transfer `OTHER` for each row, also if it shares its reference id with a trade |
| the conversion of small balances ("dust sweeping") | a transfer `OTHER` for each row. To share the received amount between the coins by their market value is not built yet |
| any other | a transfer `OTHER` |

- **A trade that is in both the trades and the ledger is stored once,** whichever comes first. The ledger
  gives its fee, the list of trades everything else. If the ledger has fees in more than one coin for
  it, the fee stays the one that Kraken lists.
- **A trade that only the ledger has,** such as an instant buy, is stored as a purchase of the coin that you
  got, paid with the coin that you gave. Its price is worked out from the two amounts, before the fee. If
  it has fees in more than one coin, it is stored without a fee.
- **A trade with one side missing waits** until a later sync brings the other. This is no error. If the
  other side never comes, its rows stay in the ledger only. A side with the amount 0, as a very small
  trade can have, is not missing.
- **The order in which the rows of an event come makes no difference.** If more of them come with a later
  sync, the app takes back the transfers and the trade that it had made of the event, and looks at all its
  rows together, as if they had come at once. So transfers can become one trade, and a trade can become
  transfers, as in a delisting of which only some rows were there. If a side is missing now, all the rows
  wait. A trade from Kraken's list stays, and only its fee can change. If a transfer of the event was
  deleted, which no endpoint does today, the ledger does not bring it back and makes no trade of the rest
  of the event: the other rows normally become transfers, and in rare cases nothing. A sync can still
  bring the trade from Kraken's list of trades, and then the rows of the event belong to that trade.
- **Rows of the type `trade` always follow the rule for a trade,** also those of a trade on margin.
- **Rows that do not make one trade,** such as those with three coins, with two forms of one coin, or with
  the amount 0 on one side, become a transfer each. If Kraken lists the trade, they give it its fee
  instead.
- **A row whose coin has a name of more than 32 characters** stays in the ledger only. The server's log
  gives its number in the database.
- **A row is in one trade or one transfer, never in both.** A trade or transfer that was deleted
  after its ledger rows were linked to it does not come back from the ledger. If a sync brings a deleted
  trade back from Kraken's list of trades, it gets the fee of the ledger again.

**A Kraken key with a query start date gives only part of your history:** Kraken returns nothing
older, and the app does not notice that something is missing. Make the key without such a date.

`POST /order/sync` checks the request and the key, then answers 202 with the id of a job. It does
not wait for the orders, trades and ledger rows, which are fetched and saved in the background:

```json
{ "jobId": 12 }
```

`GET /order/sync/12` gives the state of that job:

```json
{
  "jobId": 12,
  "state": "DONE",
  "startedAt": "2026-12-26T10:00:00.000Z",
  "endedAt": "2026-12-26T10:00:09.000Z",
  "part": null,
  "pagesRead": 15,
  "savedCount": 120,
  "skippedCount": 4,
  "savedTradeCount": 210,
  "skippedTradeCount": 7,
  "marginTradeCount": 2,
  "savedLedgerCount": 430,
  "skippedLedgerCount": 0,
  "notSaved": [
    { "orderId": "OAAAAA-BBBBB-CCCCCC", "reason": "it has no price" },
    { "tradeId": "TAAAAA-BBBBB-CCCCCC", "reason": "its price cannot be read" }
  ],
  "message": null
}
```

- **`state`:** `RUNNING`, `DONE` or `FAILED`. What was saved before a sync failed stays.
- **`startedAt`, `endedAt`:** when the sync started and ended. `endedAt` is `null` while it runs.
- **`part`:** what the sync is reading: `ORDERS`, then `TRADES`, then `LEDGER`, which includes making
  trades and transfers of the ledger, also for a key that may not read it. After a failure it
  says where the sync stopped. It is `null` before the first part and once the sync is `DONE`.
- **`pagesRead`:** how many pages the app has read and saved so far, of up to 50 orders,
  100 trades or 50 ledger rows. A request for trades by id counts as a page.
- **`savedCount`, `skippedCount`:** how many orders were saved, and how many were skipped because
  they were already stored.
- **`savedTradeCount`, `skippedTradeCount`:** the same for the trades that Kraken lists. One that the app
  had only from the ledger until then counts as saved. Trades made of the ledger are not counted.
- **`marginTradeCount`:** how many trades were left out because they were on margin.
- **`savedLedgerCount`, `skippedLedgerCount`:** how many ledger rows were saved, and how many were
  skipped because they were already stored.
- **`notSaved`:** the orders (`orderId`), trades (`tradeId`) and ledger rows (`ledgerId`) that could not
  be stored, each with the reason. An id of more than 64 characters is cut there. This list and
  the counts grow with each page.
- **`message`:** why the sync failed, or, if it is `DONE`, that the ledger was left out. Else `null`.

A job of another user, or one that does not exist, answers 404.

If a sync cannot start, `POST /order/sync` answers one of these, and makes no job:

- **400:** the sync mode or a date is wrong. The message says which.
- **401:** you are not signed in, or the access key is not one of yours.
- **403 or 502:** as above, from the check of the key. Trying again can help after a 502, but not
  after a 403 until you change the key.
- **409, "A sync of this access key is already running.":** each key has one sync at a time. The
  answer gives the id of the running job as `jobId`.
- **500:** something else went wrong, and the server's log says what failed. If the message says that
  the secret of the access key cannot be read, delete the key and add it again.

If a sync fails after the 202, its job is `FAILED` with one of these messages. All but the one of a
sync that did not finish begin with the part that failed, such as "The sync of the trades failed.",
unless the sync failed before the first part, while it loaded the exchange's list of markets. A
`RECENT` sync reads what is left. A sync that was to bring back orders you deleted must be run again in
the same mode instead, as `RECENT` does not bring them back once their time is covered:

- **A message of the 403 or 502 above:** the exchange refused the key during the sync, or could not
  be reached.
- **"The exchange is refusing requests because too many were made. Wait a few minutes, then try
  again.":** the exchange's rate limit was reached. While it reads your history, the app
  waits and tries again a few times before it gives up; while it loads the exchange's list of
  markets, it does not. If it keeps happening, check that no other program uses this key.
- **"This sync did not finish. What it saved is kept. Sync again with RECENT to read the rest. If it was
  to bring back orders you deleted, run it again in the same mode instead.":** the
  job was `RUNNING`, but for longer than `ORDER_SYNC_TIMEOUT` had saved neither a page nor a batch
  of what it makes of the ledger, nor looked up a batch of missing trades. The API stopped during the
  sync, the sync hung, or the database failed. `part` says what it was reading. The app looks for such a job when you sync its key again, so the new sync starts at once, and when you ask
  for its state. It also looks for all of them once, `ORDER_SYNC_TIMEOUT` after the API starts.
  `endedAt` is the time it was found. If the sync goes on after all, it saves nothing more. The
  command-line entry (`cli:start`) does not look for them.
- **"Internal server error":** something else went wrong, and the server's log says what failed.

Every request the app may make to an exchange is on a list in
[`allowed-calls.ts`](apps/api/src/lib/exchange/allowed-calls.ts). Any other request is stopped
before it is sent. Some requests on the list are there only for the check. They are described
below.

### Kraken

Turn on **Query closed orders & trades**: without it the key is refused. You may also turn on
**Query ledger entries**, and it is best that you do: your deposits, withdrawals, rewards and instant buys
are only in the ledger. Without it, the sync still copies your orders and trades and says that it left
the ledger out. Profit and loss, which is not built yet, will need the ledger. Leave
everything else off. The names here are those of Kraken's API docs.

| Permission | Rule |
| --- | --- |
| Query closed orders & trades | must be on |
| Query ledger entries | may be on |
| Query open orders & trades | may be on, but the app does not use it |
| Export data | may be on, but the app does not use it |
| WebSocket interface | may be on, but the app does not use it |
| Query Funds | must be off |
| Deposit | must be off |
| Withdraw | must be off |
| Earn | must be off |
| Create & modify orders | must be off |
| Cancel & close orders | must be off |
| Add withdrawal addresses | must be off |
| Update withdrawal addresses | must be off |
| any other permission | must be off |

The check makes two requests. The first asks for your latest closed orders, which must work. The
second asks Kraken for the list of the permissions that the key has. It tries no order, withdrawal
or transfer. Kraken's answer to the second also holds the key, its name, your IBAN and the IP
addresses that may use the key: the app does not read, store, log or show them.

If Kraken lists a permission that the app does not know, the message gives the name from Kraken's
list. "permissions that this app does not know" stands for a name that does not look like that of
a permission.

A key that you added earlier can be refused at its next sync, even if you have not changed it:
the check did not test Deposit, Earn and the two permissions for withdrawal addresses before. The
message names what to turn off.

We also advise you to restrict the key to the IP address of the server that runs the app, as
Kraken's key guide recommends. A stolen key is then of no use from another address. The app does
not check this setting.

### Binance

Turn on only reading: **Enable Reading** (`enableReading`). All of these must be off:

- Enable Withdrawals (`enableWithdrawals`)
- Enable Internal Transfer (`enableInternalTransfer`)
- Permits Universal Transfer (`permitsUniversalTransfer`)
- Enable Spot & Margin Trading (`enableSpotAndMarginTrading`)
- Enable Margin Loan, Repay & Transfer (`enableMargin`)
- Enable Futures (`enableFutures`)
- Enable European Options (`enableVanillaOptions`)
- Enable Portfolio Margin Trading (`enablePortfolioMarginTrading`)
- Enable FIX API Trading (`enableFixApiTrade`)

The names in plain words are ours, and Binance's page may use others. The name in brackets is
the field in Binance's API.

The check is one request, which asks Binance what the key may do. It tries no order, withdrawal
or transfer. A permission that is missing from Binance's answer refuses the key. `enableFixReadOnly`
only reads, so it may be on or off.

### Bitstamp

Turn on only **User transactions** ("View your transactions" on Bitstamp's page). Leave everything else off. Bitstamp sends an email to
activate each new key: until you do, the check answers that the exchange did not accept the key.
The check tests that these are off:

- Account balance
- Open orders
- Cancel orders
- Buy limit order, Buy market order, Buy instant order
- Sell limit order, Sell market order, Sell instant order
- Withdrawal requests
- Create crypto withdrawals
- Transfer to main account, Transfer from main account

We have not checked the names in this list against Bitstamp's own page, so its labels may differ.

Bitstamp has no request that lists what a key may do. So the check reads one of your
transactions, which must work, and then tries what the key must not be able to do. Bitstamp must
answer each of these with "No permission found":

- **Reading:** your balances, your open orders and your withdrawal requests.
- **Cancelling:** an order with an id that cannot exist, so nothing is cancelled.
- **Orders, a withdrawal and transfers, all of amount 0:** six orders (the buy and sell orders
  above, on BTC/USD), one BTC withdrawal, and one BTC transfer to and one from the main account.
  The amount is always 0, so nothing is bought, sold or moved, even if the key has the permission.

Only a BTC withdrawal is tried, as one switch on Bitstamp's page covers the withdrawals of all coins.
This was confirmed with real keys in December 2026: a key with only the permission to read
transactions was accepted, and one with the others on was refused, with each of them named.

## Fetching prices

```bash
# asks for the task, the exchange and the start date; give the market with -m
$ pnpm --filter api run cli:start prices-handler -m BTC/USD

# or give them as options
$ pnpm --filter api run cli:start prices-handler fetch-prices -m BTC/USD -e KRAKEN -s 2026-01-01 -d ASC
```

Options: `-m` the market (needed; the command does not ask for it), `-e` the exchange
(`BINANCE`, `BITSTAMP` or `KRAKEN`), `-s` the start date (any date JavaScript can read, such as
`2026-01-01`), `-d` the direction (`ASC` or `DESC`, the default), `-l` how many candles per page
and `-tp` how many pages. It asks for a missing or unknown exchange or start date. Running it
again over the same dates saves nothing twice.

## Test

Run these from the repository root; they call the scripts of `apps/api/package.json`.

```bash
# unit tests
$ pnpm --filter api run test:run

# unit tests in watch mode
$ pnpm --filter api run test:watch

# test coverage
$ pnpm --filter api run test:cov

# e2e tests (see "End-to-end tests (apps/api)" below for the database they need)
$ pnpm --filter api run test:e2e:run
```

## End-to-end tests (apps/api)

The end-to-end suite of `apps/api` runs the API against a real PostgreSQL 19 database and Redis. If your test data folder `apps/api/data/pg-test` was made by PostgreSQL 16, recreate it first: see "Moving from PostgreSQL 16 to 19" above.

**The suite empties the database it runs against**: before the tests it deletes every user, user setting, access key, order, trade, transfer, ledger row and sync job with its progress. It refuses to start unless the database named in `DATABASE_URL` ends in `_test`.

Both scripts read `apps/api/.env.test` (its values override the shell). Create that file by copying `apps/api/.env.test.example`, which points at a database called `prismaview_db_test` on the `test-db` service:

```bash
$ cp apps/api/.env.test.example apps/api/.env.test

# start the test database service (test-db in apps/api/docker-compose.yml)
$ pnpm --filter api run db:test:up

# create the prismaview_db_test database if it does not exist, apply the migrations
# and generate the Prisma client
$ pnpm --filter api run db:test:migrate

# run the suite once
$ pnpm --filter api run test:e2e:run

# run the suite in watch mode
$ pnpm --filter api run test:e2e
```

`db:test:migrate` runs `prisma migrate dev` with `.env.test`, which creates the database named in `DATABASE_URL` when it does not exist yet, and then `prisma generate`, because `migrate dev` no longer generates the client. Redis must be running too (`REDIS_URL`).

### Test database user and password

The test database has its own user and password, separate from the development database. The `test-db` service takes them from `POSTGRES_TEST_USER`, `POSTGRES_TEST_PASSWORD` and `POSTGRES_TEST_DB` in `apps/api/.env` (see `apps/api/.env.example`), not from `POSTGRES_USER` and `POSTGRES_PASSWORD`. The user, password and database name in the `DATABASE_URL` of `apps/api/.env.test` must match these three settings.

The test container keeps its data in the folder `apps/api/data/pg-test`, and PostgreSQL only sets up its user and password when that folder is empty. Removing and starting the container again does not delete that folder, so it alone keeps the old user and password. After pulling this change, do the following once, in this order:

1. Add `POSTGRES_TEST_USER`, `POSTGRES_TEST_PASSWORD` and `POSTGRES_TEST_DB` to `apps/api/.env`, and update `DATABASE_URL` in `apps/api/.env.test` to match.
2. Remove the test container, so that nothing is writing to its data folder:

   ```bash
   $ pnpm --filter api run db:test:rm
   ```

3. Delete the test data folder, once. On Linux the folder may belong to `root` or to the container's `postgres` user rather than to you (Docker creates it), so the command may need `sudo`:

   ```bash
   $ rm -rf apps/api/data/pg-test
   # on Linux, if the above fails with "Permission denied"
   $ sudo rm -rf apps/api/data/pg-test
   ```

4. Start the test container. PostgreSQL finds the folder empty and sets up the new user, password and database:

   ```bash
   $ pnpm --filter api run db:test:up
   ```

5. Apply the migrations and generate the Prisma client:

   ```bash
   $ pnpm --filter api run db:test:migrate
   ```

This wipes the test database only; these steps leave the development database in `apps/api/data/pg` alone.

## License

PrismaView is licensed under the GNU General Public License, version 3: see [LICENSE](LICENSE).
