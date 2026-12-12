<p align="center">
  <a href="http://nestjs.com/" target="blank"><img src="https://nestjs.com/img/logo-small.svg" width="200" alt="Nest Logo" /></a>
</p>

[circleci-image]: https://img.shields.io/circleci/build/github/nestjs/nest/master?token=abc123def456
[circleci-url]: https://circleci.com/gh/nestjs/nest

  <p align="center">A progressive <a href="http://nodejs.org" target="_blank">Node.js</a> framework for building efficient and scalable server-side applications.</p>
    <p align="center">
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/v/@nestjs/core.svg" alt="NPM Version" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/l/@nestjs/core.svg" alt="Package License" /></a>
<a href="https://www.npmjs.com/~nestjscore" target="_blank"><img src="https://img.shields.io/npm/dm/@nestjs/common.svg" alt="NPM Downloads" /></a>
<a href="https://circleci.com/gh/nestjs/nest" target="_blank"><img src="https://img.shields.io/circleci/build/github/nestjs/nest/master" alt="CircleCI" /></a>
<a href="https://coveralls.io/github/nestjs/nest?branch=master" target="_blank"><img src="https://coveralls.io/repos/github/nestjs/nest/badge.svg?branch=master#9" alt="Coverage" /></a>
<a href="https://discord.gg/G7Qnnhy" target="_blank"><img src="https://img.shields.io/badge/discord-online-brightgreen.svg" alt="Discord"/></a>
<a href="https://opencollective.com/nest#backer" target="_blank"><img src="https://opencollective.com/nest/backers/badge.svg" alt="Backers on Open Collective" /></a>
<a href="https://opencollective.com/nest#sponsor" target="_blank"><img src="https://opencollective.com/nest/sponsors/badge.svg" alt="Sponsors on Open Collective" /></a>
  <a href="https://paypal.me/kamilmysliwiec" target="_blank"><img src="https://img.shields.io/badge/Donate-PayPal-ff3f59.svg"/></a>
    <a href="https://opencollective.com/nest#sponsor"  target="_blank"><img src="https://img.shields.io/badge/Support%20us-Open%20Collective-41B883.svg" alt="Support us"></a>
  <a href="https://twitter.com/nestframework" target="_blank"><img src="https://img.shields.io/twitter/follow/nestframework.svg?style=social&label=Follow"></a>
</p>
  <!--[![Backers on Open Collective](https://opencollective.com/nest/backers/badge.svg)](https://opencollective.com/nest#backer)
  [![Sponsors on Open Collective](https://opencollective.com/nest/sponsors/badge.svg)](https://opencollective.com/nest#sponsor)-->

## Description

[Nest](https://github.com/nestjs/nest) framework TypeScript starter repository.

## Tools

The project pins its Node and pnpm versions in `mise.toml`. Install [mise](https://mise.jdx.dev), then run this in the repository to get them:

```bash
$ mise install
```

The Node version is named in two places, `mise.toml` and `.github/workflows/ci.yml` (`node-version` in both jobs); change both together.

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
- **TypeScript 6** (`typescript` in `apps/api/package.json`, an alias of Microsoft's `@typescript/typescript6`, which re-exports the TypeScript 6 compiler API) is what the tools load: typescript-eslint, ts-jest, the Nest CLI (`nest build`, `nest start`), ts-loader and ts-node all `require("typescript")`. Its own command is `tsc6`.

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

**The suite empties the database it runs against**: before the tests it deletes every user, user setting, access key and order. It refuses to start unless the database named in `DATABASE_URL` ends in `_test`.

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

## Support

Nest is an MIT-licensed open source project. It can grow thanks to the sponsors and support by the amazing backers. If you'd like to join them, please [read more here](https://docs.nestjs.com/support).

## Stay in touch

- Author - [Kamil Myśliwiec](https://kamilmysliwiec.com)
- Website - [https://nestjs.com](https://nestjs.com/)
- Twitter - [@nestframework](https://twitter.com/nestframework)

## License

Nest is [MIT licensed](LICENSE).
