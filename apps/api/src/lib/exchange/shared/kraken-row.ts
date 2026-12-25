import { Prisma } from '@/generated/prisma/client';
import { UnreadableRow } from '@lib/exchange/exchange.base';

/** A trade or ledger row that cannot be read. The message is the reason, in our own words */
export class UnreadableRowError extends Error {}

// What an amount column can hold: a Decimal(36, 18) has 18 digits before the point
const AMOUNT_LIMIT = 1e18;

/** Read an amount as it is, without going through a JavaScript number */
export const readAmount = (value: unknown, name: string): Prisma.Decimal => {
  if (!/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(String(value))) {
    throw new UnreadableRowError(`its ${name} cannot be read`);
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
