import {
  BadGatewayException,
  ForbiddenException,
  InternalServerErrorException,
} from '@nestjs/common';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';

// Ends each 403. It gives the title of the section, not a path or a link: a client may show the
// message to its users, who can look for a title but cannot open a path in the repository
const SEE_README = 'See "Exchange key permissions" in the README.';

/**
 * Turn the result of an exchange's key check into an HTTP answer: return if the key was
 * accepted, throw otherwise. The one place that does so, for every exchange.
 */
export function assertKeyAccepted(result: KeyCheckResult): void {
  switch (result.status) {
    case 'accepted':
      return;
    case 'wrongKey':
      throw new ForbiddenException(
        `The exchange did not accept the provided API key and secret. ${SEE_README}`,
      );
    case 'cannotReadTrades':
      throw new ForbiddenException(
        `The provided API key cannot read your trades. Turn on this permission: "${result.permission}". ${SEE_README}`,
      );
    case 'cannotReadLedger':
      throw new ForbiddenException(
        `The provided API key cannot read your ledger. Turn on this permission: "${result.permission}". ${SEE_README}`,
      );
    case 'tooBroad':
      throw new ForbiddenException(
        `The provided API key can do more than read your trades. Make sure these permissions are turned off: ${result.permissions
          .map((permission) => `"${permission}"`)
          .join(', ')}. ${SEE_README}`,
      );
    case 'unreachable':
      // Does not say that the key is wrong, so the user is asked to try again. The README
      // says what to do if that keeps failing
      throw new BadGatewayException(
        'Could not reach the exchange to check the key. Try again.',
      );
    case 'appError':
      // The server log names the exchange's answer (see `describeError` in key-check.ts)
      throw new InternalServerErrorException(
        'The exchange refused the request the app sent to check the key. This is a fault in the app, not in your key.',
      );
    default:
      // Never accept a key on a result this function does not know
      throw new Error('Unknown key check result');
  }
}
