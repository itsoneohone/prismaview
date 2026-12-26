import { Logger } from '@nestjs/common';

/** Name of the setting for how old a RUNNING job's `updatedAt` may get before it is dead, in seconds */
export const ORDER_SYNC_TIMEOUT_SETTING = 'ORDER_SYNC_TIMEOUT';

const DEFAULT_SECONDS = 120;
// A page that Kraken refuses twice can take almost 50 seconds, and its sync is not dead
const MIN_SECONDS = 60;
// The longest delay of a Node.js timer: one that is longer fires at once
const MAX_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/**
 * Turn the ORDER_SYNC_TIMEOUT setting into a number of seconds.
 *
 * @param value - The value of the setting, as ConfigService returns it (usually text)
 * @param logger - Where to log the warning about an invalid setting
 * @returns The setting when it is a whole number in the range above, else the default. A setting
 * that is unset or empty gives the default too; any other one logs one warning.
 */
export function parseOrderSyncTimeout(
  value: unknown,
  logger: Pick<Logger, 'warn'> = new Logger('OrderSyncTimeout'),
): number {
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === undefined || text === null || text === '') {
    return DEFAULT_SECONDS;
  }

  const seconds = Number(text);
  if (
    Number.isInteger(seconds) &&
    seconds >= MIN_SECONDS &&
    seconds <= MAX_SECONDS
  ) {
    return seconds;
  }

  // The value itself is not logged, as with CACHE_TTL
  logger.warn(
    `${ORDER_SYNC_TIMEOUT_SETTING} is not a whole number of seconds from ${MIN_SECONDS} to ${MAX_SECONDS}; using the default of ${DEFAULT_SECONDS} seconds`,
  );
  return DEFAULT_SECONDS;
}
