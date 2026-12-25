import {
  OrderSideEnum,
  OrderStatusEnum,
  OrderTypeEnum,
  Prisma,
} from '@/generated/prisma/client';
import { DECIMAL_ROUNDING, Decimal } from 'src/shared/utils/amounts';

/**
 * Extract the base and the quote currency out of the symbol set by the CCXT library.
 *
 * The symbol is expected to use a `/` to separate the base and the quote currency.
 * In the industry there is no standard regarding the format of the symbols, so we
 * rely on the convention set by the CCXT library.
 * Read more info here: https://docs.ccxt.com/#/README?id=symbols-and-market-ids
 *
 * @param symbol
 * @returns { base, quote, currency }
 */
export function getTickerSymbols(symbol: string) {
  const tickerSymbols = symbol.split('/');

  if (tickerSymbols.length !== 2) {
    throw new Error(`Invalid symbol '${symbol}'.`);
  }

  return {
    base: tickerSymbols[0],
    quote: tickerSymbols[1],
    // All order amounts are designated in the quote currency
    currency: tickerSymbols[1],
  };
}

export function calculateOrderAmounts(
  amount: Prisma.Decimal | number | string,
  price: Prisma.Decimal | number | string,
) {
  const amountDecimal = new Decimal(amount);
  const priceDecimal = new Decimal(price);

  return {
    filled: amountDecimal,
    price: priceDecimal,
    cost: amountDecimal.mul(priceDecimal).toDecimalPlaces(DECIMAL_ROUNDING),
  };
}

/** Give the value of an enum that a ccxt value names in any case, or null if none does */
function toEnumValue<T extends string>(
  values: Record<string, T>,
  ccxtValue: unknown,
): T | null {
  if (typeof ccxtValue !== 'string') {
    return null;
  }
  const name = ccxtValue.toUpperCase();
  return Object.values(values).find((value) => value === name) ?? null;
}

/**
 * Map the status of a ccxt order to an `OrderStatusEnum` value.
 *
 * Rule for unknown statuses: a ccxt status with no matching `OrderStatusEnum` value
 * (for example `rejected`, or no status at all) maps to `null`. Such an order is not
 * saved: the order sync leaves it out and logs it, and `ccxtToCreateOrderDbDto` refuses
 * it, so no invalid or guessed status is ever written.
 *
 * @param ccxtStatus The `status` of a ccxt order (`open`, `closed`, `canceled`, ...)
 * @returns the matching OrderStatusEnum value, or null when there is none
 */
export function toOrderStatus(ccxtStatus: unknown): OrderStatusEnum | null {
  return toEnumValue(OrderStatusEnum, ccxtStatus);
}

/**
 * Map the type of a ccxt order to an `OrderTypeEnum` value, or to null when there is none.
 *
 * ccxt passes some of Kraken's types through, such as `trailing-stop`, `iceberg` and
 * `settle-position`. The schema has no value for them: such an order is stored as MARKET, and
 * the order sync logs it.
 */
export function toOrderType(ccxtType: unknown): OrderTypeEnum | null {
  return toEnumValue(OrderTypeEnum, ccxtType);
}

/** Map the side of a ccxt order to an `OrderSideEnum` value, or to null when there is none */
export function toOrderSide(ccxtSide: unknown): OrderSideEnum | null {
  return toEnumValue(OrderSideEnum, ccxtSide);
}

/**
 * The end of a sync's period, from the date the user sent. A date without a time ("2024-02-01")
 * means the end of that day, UTC, so that the whole day is included. A date with a time is taken
 * as given.
 */
export function toSyncEndDate(value: string): Date {
  const date = new Date(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    // A UTC day always has the same length
    return new Date(date.getTime() + 24 * 60 * 60 * 1000 - 1);
  }
  return date;
}
