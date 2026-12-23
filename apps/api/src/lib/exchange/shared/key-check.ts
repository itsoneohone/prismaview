import { Logger } from '@nestjs/common';
import {
  AuthenticationError,
  BaseError,
  Exchange,
  ExchangeNotAvailable,
  NetworkError,
  OperationFailed,
  PermissionDenied,
  RateLimitExceeded,
} from 'ccxt';
import { CallNotAllowedError } from '@lib/exchange/shared/guarded-client';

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
  // Their parent class is what ccxt throws for some "server busy" and "internal error"
  // answers (Binance -1000, -1001, -1006, -1008). Exactly that class: its other subclasses
  // are answers to the request, such as CancelPending
  if (
    error instanceof OperationFailed &&
    error.constructor === OperationFailed
  ) {
    return 'unreachable';
  }
  return 'other';
}

/**
 * The code of the error that undici, which ccxt sends with, throws for a request that it
 * refuses to send. A line break or an invisible character in the key causes it, as the key
 * goes into a header. Trying again cannot help, so it is no network failure.
 */
const CANNOT_BE_SENT = 'UND_ERR_INVALID_ARG';

/** Whether a request failed because it cannot be sent (see `CANNOT_BE_SENT`) */
export const cannotBeSent = (error: unknown) =>
  (error as { code?: unknown } | undefined)?.code === CANNOT_BE_SENT;

/**
 * Run a key check, or an order sync, with a ccxt client that throws a NetworkError on every
 * request that gets no answer from the exchange's API. By itself, ccxt 4.5.96 does not, in
 * three cases:
 *
 * - its `fetch` turns only a fixed list of failure codes into a NetworkError. The others
 *   (EHOSTUNREACH), and a connection lost while the body is read, come out as they are. So
 *   whatever leaves `fetch` and is not ccxt's own error becomes one here, except for a
 *   request that cannot be sent (see `CANNOT_BE_SENT`). The signing of a request happens
 *   outside `fetch`: a secret that cannot be decoded is not affected;
 * - it returns the text of a page that is not JSON as if it were a result, unless the HTTP
 *   status is one that it knows (523 and 524 are not);
 * - a connection lost while it reads a compressed body is never noticed: the decompressor is
 *   not told, and the timeout has ended by then. The call neither returns nor fails. So
 *   answers are asked for uncompressed.
 *
 * An answer that is not JSON but has HTTP status 429 is a RateLimitExceeded, as ccxt makes of one
 * that is JSON: a proxy in front of the exchange can refuse a request in its own words.
 *
 * The client is put back as it was at the end, whether the calls succeed or fail.
 */
export async function withStrictAnswers<T>(
  exchange: Exchange,
  check: () => Promise<T>,
): Promise<T> {
  const { fetch, onRestResponse } = exchange;

  exchange.fetch = async (url, method, headers, body) => {
    try {
      return await fetch.call(
        exchange,
        url,
        method,
        { ...headers, 'Accept-Encoding': 'identity' },
        body,
      );
    } catch (error) {
      // A request that the app may not make is a mistake in the code, not in the network
      if (error instanceof BaseError || error instanceof CallNotAllowedError) {
        throw error;
      }
      if (cannotBeSent(error)) {
        throw error;
      }
      // The cause is for the log (see `classifyAndLog`)
      throw Object.assign(new NetworkError('The request failed'), {
        cause: error,
      });
    }
  };

  // ccxt calls this with every response, before it looks for errors in it
  exchange.onRestResponse = (
    ...args: Parameters<Exchange['onRestResponse']>
  ) => {
    const text = onRestResponse.apply(exchange, args);
    const [httpStatus] = args;
    const isJson = exchange.parseJson(text) !== undefined;
    if (httpStatus === 429 && !isJson) {
      throw new RateLimitExceeded('The exchange refused the request');
    }
    if (httpStatus >= 500 || !isJson) {
      throw new ExchangeNotAvailable('The answer is not from the API');
    }
    return text;
  };

  try {
    return await check();
  } finally {
    Object.assign(exchange, { fetch, onRestResponse });
  }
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

/**
 * Make a call of a key check and say how it ended. A failure is logged, except "denied".
 *
 * A call that the app may not make is thrown on: it says nothing about the key.
 */
export async function tryCall(
  call: () => Promise<unknown>,
): Promise<'success' | KeyCheckErrorKind> {
  try {
    await call();
    return 'success';
  } catch (error) {
    if (error instanceof CallNotAllowedError) {
      throw error;
    }
    return classifyAndLog(error);
  }
}

/**
 * Classify the error of a key check call (see `classifyKeyCheckError`), and log it unless
 * it is "denied".
 */
function classifyAndLog(error: unknown): KeyCheckErrorKind {
  const kind = classifyKeyCheckError(error);
  if (kind !== 'denied') {
    const { description, hasCode } = describeError(error);
    const message = `A key check call failed: ${description}`;
    const isWrapped = error instanceof BaseError && error.cause !== undefined;
    if (isWrapped && !hasCode) {
      // Network failures carry a code. Without one, it may be a mistake in the code
      logger.error(`${message} (not a known network failure)`);
    } else {
      logger.warn(message);
    }
  }
  return kind;
}

/**
 * Name an error and its causes, by class and code, such as "NetworkError < Error
 * EHOSTUNREACH". Never the messages, nor the errors: they may carry what was sent.
 */
export function describeError(error: unknown) {
  const names: string[] = [];
  let hasCode = false;
  let current = error;
  // The limit is for causes that go round in a circle
  while (current !== undefined && names.length < 5) {
    if (!(current instanceof Error)) {
      names.push(typeof current);
      break;
    }
    const { code } = current as { code?: unknown };
    const isCode = typeof code === 'string' && /^\w{1,40}$/.test(code);
    hasCode ||= isCode;
    names.push(current.constructor.name + (isCode ? ` ${code}` : ''));
    current = current.cause;
  }
  return { description: names.join(' < '), hasCode };
}
