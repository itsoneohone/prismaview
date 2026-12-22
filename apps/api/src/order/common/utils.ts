import { OrderStatusEnum, Prisma } from '@/generated/prisma/client';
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
  if (typeof ccxtStatus !== 'string') {
    return null;
  }
  const status = ccxtStatus.toUpperCase();
  return Object.values(OrderStatusEnum).includes(status as OrderStatusEnum)
    ? (status as OrderStatusEnum)
    : null;
}
