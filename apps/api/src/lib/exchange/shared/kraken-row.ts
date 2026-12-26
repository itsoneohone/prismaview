import { Prisma } from '@/generated/prisma/client';
import { UnreadableRow } from '@lib/exchange/exchange.base';

/** A trade or ledger row that cannot be read. The message is the reason, in our own words */
export class UnreadableRowError extends Error {}

// What an amount column can hold: a Decimal(36, 18) has 18 digits before the point
const AMOUNT_LIMIT = 1e18;
// It has 36 digits in all, so no number that it can hold needs a larger exponent than this, up or down
const EXPONENT_LIMIT = 36;

// What the column of an id can hold
const ID_LENGTH = 256;

/** Refuse an id that does not fit its column. One such row would fail the whole page */
export const checkIdLength = (id: string | null, name: string): void => {
  if (id?.length > ID_LENGTH) {
    throw new UnreadableRowError(`its ${name} is too long`);
  }
};

/** Read an amount as it is, without going through a JavaScript number */
export const readAmount = (value: unknown, name: string): Prisma.Decimal => {
  const match = /^-?\d+(?:\.\d+)?(?:[eE]([+-]?\d+))?$/.exec(String(value));
  if (!match) {
    throw new UnreadableRowError(`its ${name} cannot be read`);
  }
  // Before a number is made of it: written out, 1e-999999999 has a billion digits
  if (Math.abs(Number(match[1] ?? 0)) > EXPONENT_LIMIT) {
    throw new UnreadableRowError(`its ${name} cannot be stored`);
  }
  const amount = new Prisma.Decimal(String(value));
  if (amount.abs().gte(AMOUNT_LIMIT)) {
    throw new UnreadableRowError(`its ${name} cannot be stored`);
  }
  return amount;
};

/** Give what `read` returns, or the reason if it throws an `UnreadableRowError` */
export function orUnreadable<T>(read: () => T): T | UnreadableRow {
  try {
    return read();
  } catch (error) {
    // Any other error is a fault of ours, and fails the sync
    if (!(error instanceof UnreadableRowError)) {
      throw error;
    }
    return { unreadable: error.message };
  }
}
