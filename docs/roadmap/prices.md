# Prices and exchange rates

Profit and loss is shown in the user's base currency, so what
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

This is the logic of `PriceService.findTickerSymbolToMarkets`: a direct market first, USD in between as the
fallback, Bitstamp before Binance. That function only lists the markets, and no command calls it today: the price
command (`prices-handler`) fetches one given market from one given exchange. New are the USDT market, for coins that Bitstamp does not list, and the look at whether there was
a trade. The function looks at the quote coins of orders only; the service looks at trades and transfers.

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
