import { Logger } from '@nestjs/common';
import {
  AuthenticationError,
  BadRequest,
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
 * user's history (trades, deposits, withdrawals and rewards), and to refuse a key that can
 * trade, withdraw or move funds. The class of each exchange says which permissions a key may have.
 *
 * The permission names are fixed texts from the exchange classes, in the exchange's own
 * words. One exception: a name in Kraken's list that the app does not know, if it looks like the
 * name of a permission. No text of a ccxt error is ever part of a result.
 */
export type KeyCheckResult =
  // `missingLedgerPermission` is given if the key cannot read the ledger, which a key does not have to
  | { status: 'accepted'; missingLedgerPermission?: string }
  | { status: 'wrongKey' }
  // The key is real, but cannot read trades: `permission` has to be turned on
  | { status: 'cannotReadTrades'; permission: string }
  // The same for the ledger. No key check gives this, only a sync that is denied the ledger
  | { status: 'cannotReadLedger'; permission: string }
  // The key can do more than the app allows: `permissions` have to be off
  | { status: 'tooBroad'; permissions: string[] }
  // The exchange could not be reached, so nothing is known about the key
  | { status: 'unreachable' }
  // The exchange refused the request itself, as malformed: a fault in the app, not in the key
  | { status: 'appError' };

export type KeyCheckErrorKind =
  'denied' | 'authentication' | 'badRequest' | 'unreachable' | 'other';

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
  // The exchange says the request is malformed (Kraken "EGeneral:Invalid arguments"). That is
  // the app's request, whatever the key
  if (error instanceof BadRequest) {
    return 'badRequest';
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
 * Make the first call of a key check, which reads trades, and log it as check 1 of `total`.
 *
 * @returns The result of the whole key check if the call failed, or nothing if it went through
 */
export async function checkLiveness(
  { call, permission }: KeyCheck['liveness'],
  total: number,
): Promise<KeyCheckResult | undefined> {
  const outcome = await tryCall(call);
  logCheck(
    `Check 1 of ${total}: "${permission}" must be on`,
    outcome,
    outcome === 'success',
  );
  switch (outcome) {
    case 'success':
      return undefined;
    case 'denied':
      return { status: 'cannotReadTrades', permission };
    case 'unreachable':
      return { status: 'unreachable' };
    case 'badRequest':
      return { status: 'appError' };
    // 'other' too: a wrong secret is not always an AuthenticationError. ccxt has no mapping
    // for Kraken's "EAPI:Invalid signature", and throws a plain Error if it cannot decode it
    default:
      return { status: 'wrongKey' };
  }
}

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
  const total = 1 + mustFail.length;
  // If this one fails, the others prove nothing: a wrong key is refused everywhere
  const failure = await checkLiveness(liveness, total);
  if (failure) {
    return failure;
  }

  // Every call is made, so that the user learns of all the permissions at once
  const permissions = new Set<string>();
  for (const [index, check] of mustFail.entries()) {
    const outcome = await tryCall(check.call);
    logCheck(
      `Check ${index + 2} of ${total}: ${check.permissions
        .map((permission) => `"${permission}"`)
        .join(', ')} must be off`,
      outcome,
      outcome === 'denied',
    );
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

/** How a call of a key check ended, in the words of the log */
const OUTCOME_WORDS: Record<'success' | KeyCheckErrorKind, string> = {
  success: 'the call went through',
  denied: 'the exchange denied the permission',
  authentication: 'the exchange refused the key',
  badRequest: 'the exchange refused the request',
  unreachable: 'no answer from the exchange',
  other: 'the call failed',
};

/**
 * Log one check of a key and how it ended, so that the log lists every check that was made.
 * Why a call failed is logged by `tryCall`, as a warning or an error.
 *
 * @param answer What the exchange answered, in words
 */
export function logKeyCheckLine(rule: string, answer: string, passed: boolean) {
  logger.log(`${rule}: ${answer}, ${passed ? 'passed' : 'failed'}`);
}

/** Log one call of a key check and how it ended (see `logKeyCheckLine`) */
export function logCheck(
  rule: string,
  outcome: 'success' | KeyCheckErrorKind,
  passed: boolean,
) {
  logKeyCheckLine(rule, OUTCOME_WORDS[outcome], passed);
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
    if (kind === 'badRequest') {
      // The exchange refused the app's own request: a mistake in the code
      logger.error(`${message} (the exchange refused the request itself)`);
    } else if (isWrapped && !hasCode) {
      // Network failures carry a code. Without one, it may be a mistake in the code
      logger.error(`${message} (not a known network failure)`);
    } else {
      logger.warn(message);
    }
  }
  return kind;
}

/**
 * The exchange's own error code, as an exchange class attaches it to an error it throws (see
 * `withExchangeAnswer`). Only a short text of letters, digits and a few signs is kept: an
 * error code such as "EGeneral:Invalid arguments", never something that could carry a key.
 */
const EXCHANGE_ANSWER = /^[A-Za-z0-9 :._/,()'-]{1,120}$/;

/**
 * Fields of an exchange's error body that hold its code or reason: Bitstamp's `code` and
 * `reason`, Binance's `code` and `msg`, and the like.
 */
const ANSWER_FIELDS = ['code', 'reason', 'msg', 'message', 'error'];

/**
 * The texts in a field of an error body: a text or number, a list of them, or, one level
 * down, an object of them by request field, as Bitstamp sends
 * `{"reason": {"amount": ["Ensure this value is greater than 0."]}}` ("amount: Ensure ...").
 * Bitstamp's `__all__` is not a request field, so its texts stand alone.
 */
function textsOf(value: unknown, field?: string): string[] {
  if (value === '') {
    return [];
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return [
      field && field !== '__all__' ? `${field}: ${value}` : String(value),
    ];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) =>
      typeof item === 'object' ? [] : textsOf(item, field),
    );
  }
  if (field === undefined && typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => textsOf(item, key));
  }
  return [];
}

/**
 * The exchange's own code and reason, from an error that ccxt threw on its answer. ccxt's
 * message is the exchange's id, a space and the body, such as 'bitstamp {"status": "error",
 * "reason": "API key not found", "code": "API0001"}'. Only the fields in `ANSWER_FIELDS` are
 * read, never the rest of the body.
 */
function answerInCcxtMessage(error: BaseError): string | undefined {
  const start = error.message.indexOf(' {');
  if (start < 0) {
    return undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(error.message.slice(start + 1));
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const parts = ANSWER_FIELDS.flatMap((field) =>
    textsOf((body as Record<string, unknown>)[field]),
  );
  return parts.length > 0 ? parts.join(' / ') : undefined;
}

/**
 * Attach the exchange's error code to an error, so that the log names it (see
 * `describeError`). The error's message stays as it is.
 */
export function withExchangeAnswer<T extends Error>(
  error: T,
  answer: string,
): T {
  return Object.assign(error, { exchangeAnswer: answer });
}

/**
 * Name an error and its causes, by class and code, such as "NetworkError < Error
 * EHOSTUNREACH", and the exchange's error code if one was attached, such as
 * 'BadRequest "EGeneral:Invalid arguments"'. Never the messages, nor the errors: they may
 * carry what was sent.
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
    const exchangeAnswer =
      (current as { exchangeAnswer?: unknown }).exchangeAnswer ??
      (current instanceof BaseError ? answerInCcxtMessage(current) : undefined);
    const answer =
      typeof exchangeAnswer === 'string' && EXCHANGE_ANSWER.test(exchangeAnswer)
        ? ` "${exchangeAnswer}"`
        : '';
    names.push(current.constructor.name + (isCode ? ` ${code}` : '') + answer);
    current = current.cause;
  }
  return { description: names.join(' < '), hasCode };
}
