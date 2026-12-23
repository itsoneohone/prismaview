import { BadGatewayException, ForbiddenException } from '@nestjs/common';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';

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
        'The exchange did not accept the provided API key and secret.',
      );
    case 'cannotReadTrades':
      throw new ForbiddenException(
        `The provided API key cannot read your trades. Turn on this permission: "${result.permission}".`,
      );
    case 'tooBroad':
      throw new ForbiddenException(
        result.permissions.length > 0
          ? `The provided API key can do more than read your trades. Make sure these permissions are turned off: ${result.permissions
              .map((permission) => `"${permission}"`)
              .join(', ')}.`
          : 'The provided API credentials provide broad permissions.',
      );
    case 'unreachable':
      // Says nothing about the key: the user has to try again, not change it
      throw new BadGatewayException(
        'Could not reach the exchange to check the key. Try again.',
      );
    default:
      // Never accept a key on a result this function does not know
      throw new Error('Unknown key check result');
  }
}
