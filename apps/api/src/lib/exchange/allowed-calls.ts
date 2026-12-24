import { AllowedCall } from '@lib/exchange/shared/guarded-client';

/*
 * Every request that the app may make to an exchange, one list per exchange class. The app
 * promises its users that it uses their key only to read their trades, and `guardClient`
 * refuses everything that is not here. So never add a request that can place or cancel an
 * order or move funds, and none that the app does not make yet.
 *
 * An entry is one request, not a method of ccxt: a unified method such as `loadMarkets` or
 * `fetchClosedOrders` makes one or more of them. The values below are shared with the key
 * checks, which must send exactly what is pinned here.
 */

/**
 * Sent to Kraken's `CancelOrder` by the key check. It has the exact shape of a Kraken order id
 * ("O", then 5, 5 and 6 capital letters or digits), so that Kraken gets as far as checking the
 * key's permission. An id of another shape gets "EOrder:Invalid order" even from a key that may
 * not cancel (seen with a real key, December 2026). Kraken's ids are random, so none is all "A".
 * Letters and dashes only: never change it to a number (see `KrakenExchange.checkKey`).
 */
export const KRAKEN_IMPOSSIBLE_ORDER_ID = 'OAAAAA-AAAAA-AAAAAA';

/**
 * Sent to Bitstamp's `cancel_order/` by the key check. Bitstamp's order ids are large positive
 * numbers (ccxt's sample is 1453282316578816), so 0 is never the id of an order.
 */
export const BITSTAMP_IMPOSSIBLE_ORDER_ID = '0';

/**
 * The amount of every order, withdrawal and transfer that Bitstamp's key check sends. Never
 * change it, and never take it from a caller: that it is zero is what makes those calls safe
 * (see `BitstampExchange.checkKey`). A text, unlike the number 0, is never taken for an empty
 * value and left out.
 */
export const ZERO_AMOUNT = '0';

// A real market: an unknown one could be refused before the permission is looked at
export const PAIR = 'btcusd';

// The address of the all-zero public key hash. It is valid, but nobody has a key for it
export const NOBODYS_BTC_ADDRESS = '1111111111111111111114oLvT2';

// The transfers need a sub-account. Like an order id, 0 is not the id of a real one
export const NO_SUB_ACCOUNT = '0';

export const KRAKEN_CALLS: readonly AllowedCall[] = [
  // Loading the markets, for the prices and the order sync
  { method: 'GET', api: 'public', path: 'Assets' },
  { method: 'GET', api: 'public', path: 'AssetPairs' },
  // Prices
  { method: 'GET', api: 'public', path: 'OHLC' },
  // The order sync, and the key check
  { method: 'POST', api: 'private', path: 'ClosedOrders' },
  // The key check only: each of these must be denied
  { method: 'POST', api: 'private', path: 'Balance' },
  {
    method: 'POST',
    api: 'private',
    path: 'CancelOrder',
    params: { txid: KRAKEN_IMPOSSIBLE_ORDER_ID },
  },
  { method: 'POST', api: 'private', path: 'Ledgers' },
  { method: 'POST', api: 'private', path: 'WithdrawStatus' },
];

export const BINANCE_CALLS: readonly AllowedCall[] = [
  // Loading the markets, for the prices: ccxt loads spot, linear and inverse ones. With a key
  // it would also ask for the coins and margin pairs, but only clients without one load them
  { method: 'GET', api: 'public', path: 'exchangeInfo' },
  { method: 'GET', api: 'fapiPublic', path: 'exchangeInfo' },
  { method: 'GET', api: 'dapiPublic', path: 'exchangeInfo' },
  // Prices. The price command takes any market that ccxt has loaded, so also futures: linear
  // ones (margined in USDT, say) use fapiPublic and inverse (coin-margined) ones dapiPublic
  { method: 'GET', api: 'public', path: 'klines' },
  { method: 'GET', api: 'fapiPublic', path: 'klines' },
  { method: 'GET', api: 'dapiPublic', path: 'klines' },
  // The key check
  { method: 'GET', api: 'sapi', path: 'account/apiRestrictions' },
];

const ZERO_ORDER = { pair: PAIR, amount: ZERO_AMOUNT };
const ZERO_TRANSFER = {
  amount: ZERO_AMOUNT,
  currency: 'BTC',
  subAccount: NO_SUB_ACCOUNT,
};

export const BITSTAMP_CALLS: readonly AllowedCall[] = [
  // Loading the markets, for the prices
  { method: 'GET', api: 'public', path: 'markets/' },
  // Prices
  { method: 'GET', api: 'public', path: 'ohlc/{pair}/' },
  // The key check: it reads trades, so it must work
  { method: 'POST', api: 'private', path: 'user_transactions/' },
  // The key check only: each of these must be denied
  { method: 'POST', api: 'private', path: 'account_balances/' },
  { method: 'POST', api: 'private', path: 'open_orders/all/' },
  { method: 'POST', api: 'private', path: 'withdrawal-requests/' },
  {
    method: 'POST',
    api: 'private',
    path: 'cancel_order/',
    params: { id: BITSTAMP_IMPOSSIBLE_ORDER_ID },
  },
  // The same, and approved only with amount 0. Without `params` these could move funds
  { method: 'POST', api: 'private', path: 'buy/{pair}/', params: ZERO_ORDER },
  {
    method: 'POST',
    api: 'private',
    path: 'buy/market/{pair}/',
    params: ZERO_ORDER,
  },
  {
    method: 'POST',
    api: 'private',
    path: 'buy/instant/{pair}/',
    params: ZERO_ORDER,
  },
  { method: 'POST', api: 'private', path: 'sell/{pair}/', params: ZERO_ORDER },
  {
    method: 'POST',
    api: 'private',
    path: 'sell/market/{pair}/',
    params: ZERO_ORDER,
  },
  {
    method: 'POST',
    api: 'private',
    path: 'sell/instant/{pair}/',
    params: ZERO_ORDER,
  },
  {
    method: 'POST',
    api: 'private',
    path: 'btc_withdrawal/',
    params: { amount: ZERO_AMOUNT, address: NOBODYS_BTC_ADDRESS },
  },
  {
    method: 'POST',
    api: 'private',
    path: 'transfer-to-main/',
    params: ZERO_TRANSFER,
  },
  {
    method: 'POST',
    api: 'private',
    path: 'transfer-from-main/',
    params: ZERO_TRANSFER,
  },
];
