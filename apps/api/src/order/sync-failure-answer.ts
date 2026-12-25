import { ServiceUnavailableException } from '@nestjs/common';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import {
  cannotBeSent,
  classifyKeyCheckError,
} from '@lib/exchange/shared/key-check';
import { isRateLimitError } from '@lib/exchange/shared/kraken-pacer';

/**
 * Throw the HTTP exception for a failed fetch of an order sync, or return if the error says
 * nothing that the user can act on. The exceptions are those of the key check, except for a rate
 * limit. No text of the error is part of one. The request is answered by then, so the user gets
 * the exception's message with the state of the job (see `OrderSyncJobService`).
 *
 * @param error What the exchange class threw, such as an error of ccxt
 * @param tradesPermission The exchange's name for the permission to read trades, if known
 */
export function throwSyncFailureAnswer(
  error: unknown,
  tradesPermission?: string,
): void {
  // First, as ccxt's rate-limit errors are NetworkErrors too
  if (isRateLimitError(error)) {
    throw new ServiceUnavailableException(
      'The exchange is refusing requests because too many were made. Wait a few minutes, then try again.',
    );
  }
  if (cannotBeSent(error)) {
    assertKeyAccepted({ status: 'wrongKey' });
  }
  switch (classifyKeyCheckError(error)) {
    case 'denied':
      return assertKeyAccepted(
        tradesPermission
          ? { status: 'cannotReadTrades', permission: tradesPermission }
          : { status: 'wrongKey' },
      );
    case 'authentication':
      return assertKeyAccepted({ status: 'wrongKey' });
    case 'unreachable':
      return assertKeyAccepted({ status: 'unreachable' });
    // Unlike in the key check, this does not mean a wrong key: the key has just passed it
    case 'other':
      return;
  }
}
