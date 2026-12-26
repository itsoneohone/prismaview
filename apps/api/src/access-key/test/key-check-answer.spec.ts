import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BadGatewayException,
  ForbiddenException,
  HttpException,
  InternalServerErrorException,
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
      'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
    );
  });

  it("should answer 500 when the exchange refused the app's request, not blame the key", () => {
    const error = answer({ status: 'appError' });

    expect(error).toBeInstanceOf(InternalServerErrorException);
    expect(error.message).toBe(
      'The exchange refused the request the app sent to check the key. This is a fault in the app, not in your key.',
    );
  });

  it('should answer 403 and name the permission to turn on', () => {
    const error = answer({
      status: 'cannotReadTrades',
      permission: 'Query closed orders & trades',
    });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API key cannot read your trades. Turn on this permission: "Query closed orders & trades". See "Exchange key permissions" in the README.',
    );
  });

  it('should return for a key that cannot read the ledger, and answer 403 to a sync that is denied it', () => {
    const permission = 'Query ledger entries';

    expect(
      answer({ status: 'accepted', missingLedgerPermission: permission }),
    ).toBeUndefined();
    const error = answer({ status: 'cannotReadLedger', permission });
    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API key cannot read your ledger. Turn on this permission: "Query ledger entries". See "Exchange key permissions" in the README.',
    );
  });

  it('should answer 403 and name every permission to turn off', () => {
    const error = answer({
      status: 'tooBroad',
      permissions: ['Query Funds', 'Withdraw'],
    });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Query Funds", "Withdraw". See "Exchange key permissions" in the README.',
    );
  });

  it('should answer 403 and name a single permission to turn off', () => {
    const error = answer({ status: 'tooBroad', permissions: ['Open orders'] });

    expect(error).toBeInstanceOf(ForbiddenException);
    expect(error.message).toBe(
      'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Open orders". See "Exchange key permissions" in the README.',
    );
  });

  it('should answer 502 when the exchange could not be reached', () => {
    const error = answer({ status: 'unreachable' });

    expect(error).toBeInstanceOf(BadGatewayException);
    expect(error.message).toBe(
      'Could not reach the exchange to check the key. Try again.',
    );
  });

  it('should name a section that the README has, with a part for each exchange', () => {
    const readme = readFileSync(
      join(__dirname, '../../../../../README.md'),
      'utf8',
    );
    const [, title] = answer({ status: 'wrongKey' }).message.match(
      /See "(.+)" in the README\.$/,
    );
    const section = readme
      .split(/^## /m)
      .find((s) => s.startsWith(`${title}\n`));

    expect(section?.match(/^### .+$/gm)).toEqual([
      '### Kraken',
      '### Binance',
      '### Bitstamp',
    ]);
  });

  it('should not accept a key, nor blame it, on an unknown result', () => {
    const error = answer({ status: 'unknown' } as unknown as KeyCheckResult);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(HttpException);
  });
});
