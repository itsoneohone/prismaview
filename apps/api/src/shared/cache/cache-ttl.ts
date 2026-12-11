import { Logger } from '@nestjs/common';

/** Name of the setting that holds the cache TTL, in milliseconds */
export const CACHE_TTL_SETTING = 'CACHE_TTL';

/** What parsePVCacheTtl logs a warning with */
export interface PVCacheTtlLogger {
  warn(message: string): unknown;
}

/**
 * Turn the CACHE_TTL setting into a number of milliseconds for the cache.
 *
 * ConfigService returns settings as text, and the cache stores set an expiry only for a finite
 * number, so the text must be converted before it reaches the cache.
 *
 * @param value - The value of the setting, as ConfigService returns it (usually text)
 * @param defaultTtl - The TTL in milliseconds to use when the setting is unset, empty or invalid
 * @param logger - Where to log the warning about an invalid setting
 * @returns The setting as a number when it is a positive finite number, else `defaultTtl`. An
 * invalid setting (text, zero, negative) logs one warning that names the setting and the default.
 */
export function parsePVCacheTtl(
  value: unknown,
  defaultTtl: number,
  logger: PVCacheTtlLogger = new Logger('CacheTtl'),
): number {
  if (value === undefined || value === null) {
    return defaultTtl;
  }

  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '') {
    return defaultTtl;
  }

  const ttl =
    typeof text === 'number'
      ? text
      : typeof text === 'string'
        ? Number(text)
        : NaN;
  if (Number.isFinite(ttl) && ttl > 0) {
    return ttl;
  }

  // The value itself is not logged: only the name of the setting and the default
  logger.warn(
    `${CACHE_TTL_SETTING} is not a positive number of milliseconds; using the default of ${defaultTtl} ms`,
  );
  return defaultTtl;
}
