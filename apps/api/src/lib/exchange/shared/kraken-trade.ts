import { kraken } from 'ccxt';
import { OrderSideEnum, Prisma } from '@/generated/prisma/client';
import { ExchangeTrade, TradeValue } from '@lib/exchange/exchange.base';
import { toCoinName } from '@lib/exchange/shared/kraken-coin';
import {
  checkIdLength,
  orUnreadable,
  readAmount,
  UnreadableRowError,
} from '@lib/exchange/shared/kraken-row';

const COIN_LENGTH = 32;

const SIDES = new Map<unknown, OrderSideEnum>([
  ['buy', OrderSideEnum.BUY],
  ['sell', OrderSideEnum.SELL],
]);

const readPositive = (value: unknown, name: string): Prisma.Decimal => {
  const amount = readAmount(value, name);
  if (amount.isNegative()) {
    throw new UnreadableRowError(`its ${name} is negative`);
  }
  return amount;
};

// Kraken writes the type of an order with a hyphen, and that of a trade also with a space
const isSettlement = (type: unknown) =>
  /^settle[- ]position$/.test(String(type));

/**
 * Whether a trade is one on margin: it has a margin, or it opens, closes or settles a position. Its
 * `leverage` is not looked at, as Kraken's own sample gives 5 for a trade without a margin.
 */
const isMarginTrade = (trade: Record<string, unknown>): boolean =>
  !readAmount(trade.margin, 'margin').isZero() ||
  Boolean(trade.posstatus) ||
  String(trade.misc)
    .split(',')
    .some((word) => word.trim() === 'closing') ||
  isSettlement(trade.ordertype);

/** Whether one of Kraken's orders is on margin. Its `descr.leverage` is "none" for any other */
export const isMarginOrder = (order: any): boolean => {
  const { leverage, ordertype } = order?.descr ?? {};
  return (
    (leverage !== undefined && leverage !== null && leverage !== 'none') ||
    isSettlement(ordertype)
  );
};

const readPair = (exchange: kraken, pair: unknown) => {
  const market =
    typeof pair === 'string' && pair !== ''
      ? exchange.resolveMarketByAltnameOrId(pair)
      : undefined;
  if (!market?.base || !market.quote) {
    throw new UnreadableRowError('its pair is not a base and a quote currency');
  }
  // Kraken's own names. For a listed pair, ccxt has only its own codes outside `info`
  const base = toCoinName(exchange, market.info?.base ?? market.baseId);
  const quote = toCoinName(exchange, market.info?.quote ?? market.quoteId);
  if (base.length > COIN_LENGTH || quote.length > COIN_LENGTH) {
    throw new UnreadableRowError('its symbol is too long');
  }
  return { symbol: `${base}/${quote}`, base, quote };
};

/**
 * Read the fee of one of Kraken's trades. It can be negative: a rebate. Kraken gives it in the quote
 * currency, whatever it was paid in.
 */
export const readTradeFee = (
  trade: unknown,
  quote: string,
): Pick<ExchangeTrade, 'fee' | 'feeCurrency'> => {
  const { fee } = (trade ?? {}) as Record<string, unknown>;
  return fee === undefined || fee === null
    ? { fee: null, feeCurrency: null }
    : { fee: readAmount(fee, 'fee'), feeCurrency: quote };
};

const readTrade = (
  exchange: kraken,
  trade: Record<string, unknown>,
  time: number | undefined,
): ExchangeTrade => {
  const side = SIDES.get(trade.type);
  if (!side) {
    throw new UnreadableRowError('its side is not buy or sell');
  }
  if (time === undefined) {
    throw new UnreadableRowError('it has no date');
  }
  const orderId =
    typeof trade.ordertxid === 'string' && trade.ordertxid
      ? trade.ordertxid
      : null;
  checkIdLength(orderId, 'order id');
  const coins = readPair(exchange, trade.pair);
  return {
    ...coins,
    orderId,
    datetime: new Date(time),
    side,
    price: readPositive(trade.price, 'price'),
    amount: readPositive(trade.vol, 'amount'),
    cost: readPositive(trade.cost, 'cost'),
    ...readTradeFee(trade, coins.quote),
    rawData: trade as Prisma.InputJsonObject,
  };
};

/**
 * Read a trade of `TradesHistory` or `QueryTrades`. ccxt's `parseTrade` is not used: it makes
 * JavaScript numbers of the amounts.
 *
 * Kraken's docs do not say that both calls give the same fields. So a trade that lacks one that is
 * needed is unreadable, `margin` included: without it, one on margin would be taken for a common one.
 *
 * @param exchange A client with its markets loaded
 * @param time When it was made, in whole milliseconds, if that is known
 */
export function toTradeValue(
  exchange: kraken,
  trade: unknown,
  time: number | undefined,
): TradeValue {
  if (!exchange.isDictionary(trade)) {
    return { unreadable: 'it is not a trade' };
  }
  const fields = trade as Record<string, unknown>;
  return orUnreadable(() =>
    isMarginTrade(fields)
      ? { isMargin: true }
      : readTrade(exchange, fields, time),
  );
}
