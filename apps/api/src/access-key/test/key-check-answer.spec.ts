import {
  BadGatewayException,
  ForbiddenException,
  HttpException,
} from '@nestjs/common';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';

describe('assertKeyAccepted', () => {
  const answer = (result: KeyCheckResult): Error => {
    try {
      assertKeyAccepted(result);
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it('should return for an accepted key', () => {
    expect(answer({ status: 'accepted' })).toBeUndefined();
  });

  it('should answer 403 for a wrong key, without mentioning websockets', () => {
    const error = answer({ status: 'wrongKey' });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The exchange did not accept the provided API key and secret.',
    );
  });

  it('should answer 403 and name the permission to turn on', () => {
    const error = answer({
      status: 'cannotReadTrades',
      permission: 'Query closed orders & trades',
    });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toContain(
      'Turn on this permission: "Query closed orders & trades"',
    );
  });

  it('should answer 403 and name every permission to turn off', () => {
    const error = answer({
      status: 'tooBroad',
      permissions: ['Query Funds', 'Withdraw'],
    });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toContain('turned off: "Query Funds", "Withdraw".');
  });

  it('should answer 403 and name a single permission to turn off', () => {
    const error = answer({ status: 'tooBroad', permissions: ['Open orders'] });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Open orders".',
    );
  });

  it('should answer 502 when the exchange could not be reached', () => {
    const error = answer({ status: 'unreachable' });

    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe(
      'Could not reach the exchange to check the key. Try again.',
    );
  });

  it('should not accept a key, nor blame it, on an unknown result', () => {
    const error = answer({ status: 'unknown' } as unknown as KeyCheckResult);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(HttpException);
  });
});
