import { kraken, Market } from 'ccxt';

/**
 * The currencies that a pair can be quoted in, by the names that Kraken uses in a pair such as
 * "ETCEUR". Those of the listed pairs are added to them. PYUSD and RLUSD are here even if no
 * listed pair is quoted in them, as they cast doubt on a name such as "EOSPYUSD".
 */
const QUOTES = [
  ...['USD', 'EUR', 'GBP', 'CAD', 'JPY', 'AUD', 'CHF', 'XBT', 'ETH'],
  ...['USDT', 'USDC', 'DAI', 'PYUSD', 'RLUSD'],
];

/**
 * Work out the currencies of a pair that is not in Kraken's list, such as one it has delisted.
 * An order on it names only the pair, such as "EOSEUR".
 *
 * Wrong currencies are worse than an order left out, so a split needs all of this:
 * - its end is a known quote currency: one of `QUOTES`, or the quote of a listed pair;
 * - its start is a known currency: one in Kraken's list of assets, or in ccxt's own table of
 *   Kraken's deposit methods, which still has some that were delisted, such as EOS;
 * - the name has no other possible split. Another one is possible if it ends in a known quote
 *   currency, whatever its start, or if both its parts are known currencies. So "SPYUSD" is in
 *   doubt (SPY/USD or S/PYUSD), and a pair quoted in PYUSD or RLUSD always is.
 *
 * This is strong evidence, not proof. A split is still wrong if the real quote currency is not
 * known as one, its name ends in a known one, and what comes before that is by chance a known
 * currency. If the real quote is at least a known currency, the real base must be unknown too: a
 * pair of an unknown "AN" with TUSD would be read as ANT/USD. TUSD is not in `QUOTES`, as every
 * currency ending in T would then be in doubt against USD.
 *
 * Kraken's older ids, such as "XETCZEUR", are not split: the orders in ccxt's samples name a pair
 * by its short name, and taking "XETH" for a quote currency makes "SN/ETH" of "SNXETH".
 *
 * ccxt's own `getDelistedMarketById` is not used: it splits by length, and makes "MATI/CEUR" of
 * "MATICEUR".
 *
 * @param exchange A client with its markets loaded
 * @returns What ccxt's parser needs of a market, or undefined if the split is in doubt
 */
export function resolveUnlistedPair(
  exchange: kraken,
  pair: string,
): Market | undefined {
  // Anything else is not two names put together, such as "EOS/EUR"
  if (!/^[\w.]+$/.test(pair)) {
    return undefined;
  }
  const assets = exchange.currencies ?? {};
  // Kraken's short name, such as XBT, for ccxt's BTC
  const nameOf = (code: string): string => assets[code]?.info?.altname ?? code;
  const currencies = new Set([
    ...Object.keys(assets).map(nameOf),
    ...Object.keys(exchange.options.depositMethods ?? {}),
    'TUSD',
  ]);
  const quotes = new Set([
    ...QUOTES,
    ...Object.values(exchange.markets ?? {}).map(({ quote }) => nameOf(quote)),
  ]);

  const possible = Array.from({ length: pair.length - 1 }, (_, i) => ({
    baseId: pair.slice(0, i + 1),
    quoteId: pair.slice(i + 1),
  })).filter(
    ({ baseId, quoteId }) =>
      quotes.has(quoteId) ||
      (currencies.has(baseId) && currencies.has(quoteId)),
  );
  if (possible.length !== 1) {
    return undefined;
  }
  const [{ baseId, quoteId }] = possible;
  if (!currencies.has(baseId) || !quotes.has(quoteId)) {
    return undefined;
  }
  const base = exchange.safeCurrencyCode(baseId);
  const quote = exchange.safeCurrencyCode(quoteId);
  return { symbol: `${base}/${quote}`, base, quote, baseId, quoteId } as Market;
}
