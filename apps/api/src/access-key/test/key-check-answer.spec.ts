import { ForbiddenException, HttpException } from '@nestjs/common';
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

  it('should answer 403 when the exchange class names no permission', () => {
    const error = answer({ status: 'tooBroad', permissions: [] });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API credentials provide broad permissions.',
    );
  });

  it.each([{ status: 'unreachable' }, { status: 'unknown' }])(
    'should not accept a key, nor blame it, on %p',
    (result) => {
      const error = answer(result as KeyCheckResult);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(HttpException);
    },
  );
});
