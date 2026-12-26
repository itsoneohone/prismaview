# Plan the user interface from scratch

The app has no real user interface yet. The
Handlebars pages in `apps/api/views` (a sign-in page, an index page, a header) are
leftovers, not a starting point. Plan the whole interface before building any of it:
who uses it, the screens, the framework, where it lives in the repository, how it signs
in, and how it talks to the API.

The plan must cover these, found while building the key checks and the Kraken sync:
- **Adding a key is slow.** Before a key is stored, the API makes test calls to the
  exchange. Bitstamp took about 22 seconds (measured 2026-12-24).
  The others are worked out from the code, not timed: Binance about 1 second, Kraken about
  4 seconds (two calls, with 3 seconds between them). If
  the exchange answers slowly, it can take up to about 23 seconds for Kraken (10 for each
  call) and 2.5 minutes for Bitstamp. The screen must show
  that the check is running, say it can take up to half a minute, and stop a second
  click.
- **A sync is slower still.** The same key check runs before every sync, inside the
  request. The orders, trades and ledger are then fetched in the background (see "Orders:
  sync from an exchange" in `.claude/docs/architecture.md`): at Kraken's slowest pace the orders alone take about 40 seconds for 500 and about 5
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
- the plan is turned into Build items in `ROADMAP.md`, each with a "Done when" list.
