import {
  LedgerEntry,
  OrderSideEnum,
  Prisma,
  TransferKindEnum,
} from '@/generated/prisma/client';
import { ledgerRuleOf } from '@lib/exchange/shared/kraken-ledger-rule';

/**
 * Decimals for exact sums. Those of `Prisma.Decimal` are rounded to 20 digits, by a mode that
 * `src/shared/utils/amounts.ts` changes for all, and the columns hold 36.
 */
const Exact = Prisma.Decimal.clone({
  defaults: true,
  precision: 100,
  rounding: Prisma.Decimal.ROUND_HALF_UP,
});

// What the columns of a trade and a transfer can hold
const COIN_LENGTH = 32;
const AMOUNT_LIMIT = 1e18;
const DECIMAL_PLACES = 18;

export const isCoinTooLong = (coin: string) => coin.length > COIN_LENGTH;
const isTooLarge = (amount: Prisma.Decimal) => amount.abs().gte(AMOUNT_LIMIT);

type Coin = 'currency' | 'exchangeCurrency';

/** Add up a column of the rows for each coin. A coin whose sum is zero is left out */
function sumByCoin(
  rows: LedgerEntry[],
  column: 'amount' | 'fee',
  coin: Coin,
): [string, Prisma.Decimal][] {
  const sums = new Map<string, Prisma.Decimal>();
  for (const row of rows) {
    const sum = sums.get(row[coin]) ?? new Exact(0);
    sums.set(row[coin], sum.plus(row[column] ?? 0));
  }
  return [...sums].filter(([, sum]) => !sum.isZero());
}

// Kraken's fee credits. A row in them is only the fee of a trade, never a side of it
const FEE_CREDITS = 'KFEE';

/**
 * Whether at least one coin, by Kraken's name, went out and one came in. If not, rows are missing,
 * unless a coin has a row with the amount 0: in a very small trade, one side can round to nothing.
 */
export function isComplete(rows: LedgerEntry[]): boolean {
  const sums = sumByCoin(rows, 'amount', 'exchangeCurrency');
  if (
    sums.some(([, sum]) => sum.isPositive()) &&
    sums.some(([, sum]) => sum.isNegative())
  ) {
    return true;
  }
  const sides = rows.filter(
    ({ exchangeCurrency }) => exchangeCurrency !== FEE_CREDITS,
  );
  // By the row and not by the sum: a coin that came in and went out again is no side
  return (
    sides.some(({ amount }) => amount.isZero()) &&
    new Set(sides.map(({ exchangeCurrency }) => exchangeCurrency)).size > 1
  );
}

/**
 * Give the kind of transfer that each row of an event is, if the event is a move and no trade: one
 * between two forms of a coin, or a delisting that gave as much of the new coin as it took of the old.
 */
export function moveKind(rows: LedgerEntry[]): TransferKindEnum | undefined {
  const isBalanced = rows
    .reduce((sum, { amount }) => sum.plus(amount), new Exact(0))
    .isZero();
  const coins = new Set(
    rows
      .filter(({ amount }) => !amount.isZero())
      .map(({ currency }) => currency),
  );
  if (coins.size === 1) {
    return isBalanced ? TransferKindEnum.INTERNAL : TransferKindEnum.OTHER;
  }
  const isDelisting = rows.every((row) => ledgerRuleOf(row) === 'DELISTING');
  return isDelisting &&
    isBalanced &&
    sumByCoin(rows, 'amount', 'currency').length <= 2
    ? TransferKindEnum.INTERNAL
    : undefined;
}

export interface EventFee {
  // Null if the rows report no fee, or one that `isUnclear`
  fee: Prisma.Decimal | null;
  // Null also if the fee is zero
  feeCurrency: string | null;
  // The fee is in more than one coin, or does not fit the columns of a trade
  isUnclear: boolean;
}

/** Give the fee of an event from all its rows */
export function eventFee(rows: LedgerEntry[]): EventFee {
  const none = { fee: null, feeCurrency: null, isUnclear: false } as const;
  if (rows.every(({ fee }) => fee === null)) {
    return none;
  }
  const fees = sumByCoin(rows, 'fee', 'currency');
  if (fees.length === 0) {
    return { ...none, fee: new Prisma.Decimal(0) };
  }
  const [[feeCurrency, fee]] = fees;
  return fees.length > 1 || isCoinTooLong(feeCurrency) || isTooLarge(fee)
    ? { ...none, isUnclear: true }
    : { fee: new Prisma.Decimal(fee), feeCurrency, isUnclear: false };
}

/**
 * Make a trade of the rows of an event: a purchase of the coin that came in, for the one that went
 * out. The amounts are those of the rows, without the fee taken off.
 *
 * @returns undefined if the rows are not one coin for another, or do not fit the columns of a trade
 */
export function toLedgerTrade(rows: LedgerEntry[]) {
  const sides = sumByCoin(rows, 'amount', 'currency');
  const bought = sides.find(([, sum]) => sum.isPositive());
  const spent = sides.find(([, sum]) => sum.isNegative());
  if (sides.length !== 2 || !bought || !spent) {
    return undefined;
  }
  const [base, amount] = bought;
  const [quote, cost] = [spent[0], spent[1].abs()];
  const price = cost.div(amount).toDecimalPlaces(DECIMAL_PLACES);
  const { isUnclear, ...fee } = eventFee(rows);
  if (
    [base, quote].some(isCoinTooLong) ||
    [amount, cost, price].some(isTooLarge) ||
    // Too small for the column
    price.isZero() ||
    // Of a single coin: a fee in several is left out, but one that does not fit makes it no trade
    (isUnclear && sumByCoin(rows, 'fee', 'currency').length === 1)
  ) {
    return undefined;
  }
  return {
    symbol: `${base}/${quote}`,
    base,
    quote,
    side: OrderSideEnum.BUY,
    datetime: new Date(
      Math.min(...rows.map(({ datetime }) => datetime.getTime())),
    ),
    price: new Prisma.Decimal(price),
    amount: new Prisma.Decimal(amount),
    cost: new Prisma.Decimal(cost),
    ...fee,
  };
}
