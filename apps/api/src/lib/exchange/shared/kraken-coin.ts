import { kraken } from 'ccxt';

// Kraken marks the same coin in another wallet or product, such as staked or in Earn, by an ending
const ENDING = /\.[SMFBP]$/;

// Not in ccxt's table: Kraken's name for staked ether
const STAKED_ETHER = 'ETH2';

/**
 * Give the app's name for a coin from Kraken's own: BTC for XXBT, XBT and XBT.M, EUR for ZEUR, ETH
 * for ETH2.S. ccxt's table has most of the names, but ccxt keeps the endings.
 *
 * Digits before an ending say how the coin is staked, as in MATIC04.S, unless they are part of the
 * coin's name, as in C98.S.
 *
 * @param exchange A client with its markets loaded, which gives it Kraken's list of assets
 * @param name Kraken's name, not a code that ccxt has mapped already: ccxt makes LUNA of LUNA2 and
 * LUNC of LUNA, so mapping twice gives another coin
 * @returns `name` as it is if nothing is known about it
 */
export function toCoinName(exchange: kraken, name: string): string {
  let coin = name;
  if (ENDING.test(name)) {
    coin = name.replace(ENDING, '');
    const isKnown =
      Object.hasOwn(exchange.currencies_by_id ?? {}, coin) ||
      Object.hasOwn(exchange.commonCurrencies, coin);
    if (!isKnown) {
      coin = coin.replace(/(.)\d+$/, '$1');
    }
  }
  if (coin === STAKED_ETHER) {
    return 'ETH';
  }
  if (coin.includes('.')) {
    return coin;
  }
  const code = exchange.safeCurrencyCode(coin);
  // ccxt also turns a name that it does not know into capitals
  return !code || code === coin.toUpperCase() ? coin : code;
}
