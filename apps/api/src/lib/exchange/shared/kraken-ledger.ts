import { kraken } from 'ccxt';
import { Prisma } from '@/generated/prisma/client';
import { ExchangeLedgerEntry, LedgerValue } from '@lib/exchange/exchange.base';
import { toCoinName } from '@lib/exchange/shared/kraken-coin';
import {
  orUnreadable,
  readAmount,
  UnreadableRowError,
} from '@lib/exchange/shared/kraken-row';

/**
 * The fields that a row of Kraken's ledger has. They are stored as received. Any other is not: none of
 * these is a wallet address, but one that Kraken adds one day could be.
 */
const FIELDS = [
  'refid',
  'time',
  'type',
  'subtype',
  'aclass',
  'asset',
  'amount',
  'fee',
  'balance',
];

// What the column can hold
const REFID_LENGTH = 256;

/** Give a text of Kraken's, or null if there is none */
const readText = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

const readEntry = (
  exchange: kraken,
  row: Record<string, unknown>,
  time: number | undefined,
): ExchangeLedgerEntry => {
  if (time === undefined) {
    throw new UnreadableRowError('it has no date');
  }
  const exchangeCurrency = readText(row.asset);
  if (!exchangeCurrency) {
    throw new UnreadableRowError('it has no coin');
  }
  const refid = readText(row.refid);
  if (refid?.length > REFID_LENGTH) {
    throw new UnreadableRowError('its reference id is too long');
  }
  const hasFee = row.fee !== undefined && row.fee !== null;
  return {
    refid,
    datetime: new Date(time),
    type: readText(row.type),
    subtype: readText(row.subtype),
    currency: toCoinName(exchange, exchangeCurrency),
    exchangeCurrency,
    amount: readAmount(row.amount, 'amount'),
    fee: hasFee ? readAmount(row.fee, 'fee') : null,
    rawData: Object.fromEntries(
      Object.entries(row).filter(([field]) => FIELDS.includes(field)),
    ) as Prisma.InputJsonObject,
  };
};

/**
 * Read a row of `Ledgers`. Its type, subtype and coin may be unknown to the app: the row is given all
 * the same. Without a date, a coin or an amount it is unreadable.
 *
 * @param exchange A client with its markets loaded
 * @param time When the balance changed, in whole milliseconds, if that is known
 */
export function toLedgerValue(
  exchange: kraken,
  row: unknown,
  time: number | undefined,
): LedgerValue {
  if (!exchange.isDictionary(row)) {
    return { unreadable: 'it is not a ledger row' };
  }
  return orUnreadable(() =>
    readEntry(exchange, row as Record<string, unknown>, time),
  );
}
