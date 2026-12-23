import { Logger } from '@nestjs/common';
import { AuthenticationError, NetworkError, PermissionDenied } from 'ccxt';

/**
 * What an exchange says about an API key. The app promises to use a key only to read the
 * user's trades, so only a key that can do that, and nothing else, is accepted.
 *
 * The permission names are fixed texts from the exchange classes, in the exchange's own
 * words. No text of a ccxt error is ever part of a result.
 */
export type KeyCheckResult =
  | { status: 'accepted' }
  | { status: 'wrongKey' }
  // The key is real, but cannot read trades: `permission` has to be turned on
  | { status: 'cannotReadTrades'; permission: string }
  // The key can do more than read trades: `permissions` have to be off
  | { status: 'tooBroad'; permissions: string[] }
  // The exchange could not be reached, so nothing is known about the key
  | { status: 'unreachable' };

export type KeyCheckErrorKind =
  'denied' | 'authentication' | 'unreachable' | 'other';

/**
 * Say what a failed ccxt call means for a key check.
 *
 * ccxt's PermissionDenied extends AuthenticationError, so it is tested first, and exactly:
 * its subclass AccountNotEnabled does not say that the key lacks a permission.
 */
export function classifyKeyCheckError(error: unknown): KeyCheckErrorKind {
  if (
    error instanceof PermissionDenied &&
    error.constructor === PermissionDenied
  ) {
    return 'denied';
  }
  if (error instanceof AuthenticationError) {
    return 'authentication';
  }
  // Timeouts, outages, maintenance, rate limits and nonce errors all extend NetworkError
  if (error instanceof NetworkError) {
    return 'unreachable';
  }
  return 'other';
}

export interface KeyCheck {
  // A call that reads trades: it proves that the key is real and can do what the app needs
  liveness: { call: () => Promise<unknown>; permission: string };
  // Calls that must be denied. `permissions` are those that would let the call through
  mustFail: { call: () => Promise<unknown>; permissions: string[] }[];
}

const logger = new Logger('KeyCheck');

/**
 * Check a key with trial calls, for an exchange that cannot list what a key may do.
 *
 * The calls run one after another, never in parallel: exchanges want each request of a key
 * to carry a higher nonce than the one before.
 */
export async function runKeyCheck({
  liveness,
  mustFail,
}: KeyCheck): Promise<KeyCheckResult> {
  // If this one fails, the others prove nothing: a wrong key is refused everywhere
  const livenessOutcome = await tryCall(liveness.call);
  switch (livenessOutcome) {
    case 'success':
      break;
    case 'denied':
      return { status: 'cannotReadTrades', permission: liveness.permission };
    case 'unreachable':
      return { status: 'unreachable' };
    // 'other' too: a wrong secret is not always an AuthenticationError. ccxt has no mapping
    // for Kraken's "EAPI:Invalid signature", and throws a plain Error if it cannot decode it
    default:
      return { status: 'wrongKey' };
  }

  // Every call is made, so that the user learns of all the permissions at once
  const permissions = new Set<string>();
  for (const check of mustFail) {
    const outcome = await tryCall(check.call);
    if (outcome === 'unreachable') {
      // The check cannot be completed, whatever the calls that are left would say
      return { status: 'unreachable' };
    }
    // Only "permission denied" proves that a permission is off
    if (outcome !== 'denied') {
      check.permissions.forEach((permission) => permissions.add(permission));
    }
  }

  return permissions.size > 0
    ? { status: 'tooBroad', permissions: [...permissions] }
    : { status: 'accepted' };
}

async function tryCall(
  call: () => Promise<unknown>,
): Promise<'success' | KeyCheckErrorKind> {
  try {
    await call();
    return 'success';
  } catch (error) {
    const kind = classifyKeyCheckError(error);
    if (kind !== 'denied') {
      // The class name only: the message and the error may carry what was sent
      logger.warn(
        `A key check call failed: ${error instanceof Error ? error.constructor.name : typeof error}`,
      );
    }
    return kind;
  }
}
