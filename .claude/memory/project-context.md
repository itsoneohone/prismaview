# Project Context

<!--
Project-level domain context — what this project is, who uses it,
constraints, and what "done" looks like.

This file loads every session, so keep it short — essential context only.
Detailed reference belongs in .claude/docs/architecture.md and
.claude/docs/conventions.md.

Good entries: business domain concepts, key constraints, who the users
are, what "done" looks like for this project.

Bad entries: file paths, code patterns, git history (Claude can read
those directly).
-->

- **What it is:** a personal tool that collects the owner's crypto trades and price history
  from exchanges, so they can be analysed in one place.
- **Users:** each account sees only its own orders and access keys; an admin role exists.
- **Exchanges:** order sync works for Kraken only; Binance and Bitstamp are named but their
  order sync is not built. Prices can be fetched from all three.
- **Money is exact:** prices, amounts, costs and fees are stored as decimals, never floating point.
- **Exchange secrets are sensitive:** users' API secrets are stored in the database encrypted,
  under a server key (`ACCESS_KEY_ENCRYPTION_KEY`), and are never returned by the API. If that
  key is lost or changed, stored secrets cannot be read and users must add their keys again.
  No exchange key lives in the environment.
- **Local data can be rebuilt:** the local databases may be recreated; orders and prices are
  fetched again from the exchanges.
- **Done means:** CI green (lint, type check, unit and end-to-end tests, build) and the
  documents updated in the same change.
