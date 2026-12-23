import {
  AccountNotEnabled,
  AccountSuspended,
  AuthenticationError,
  BadResponse,
  ExchangeError,
  ExchangeNotAvailable,
  InvalidNonce,
  InvalidOrder,
  NetworkError,
  OnMaintenance,
  PermissionDenied,
  RequestTimeout,
} from 'ccxt';
import {
  classifyKeyCheckError,
  KeyCheck,
  runKeyCheck,
} from '@lib/exchange/shared/key-check';

describe('classifyKeyCheckError', () => {
  it.each([
    ['denied', new PermissionDenied('x')],
    // A subclass of PermissionDenied, which does not mean "permission denied"
    ['authentication', new AccountNotEnabled('x')],
    ['authentication', new AuthenticationError('x')],
    ['authentication', new AccountSuspended('x')],
    ['unreachable', new NetworkError('x')],
    ['unreachable', new RequestTimeout('x')],
    ['unreachable', new ExchangeNotAvailable('x')],
    ['unreachable', new OnMaintenance('x')],
    ['unreachable', new InvalidNonce('x')],
    ['other', new ExchangeError('x')],
    ['other', new InvalidOrder('x')],
    ['other', new BadResponse('x')],
    ['other', new Error('PermissionDenied')],
    ['other', undefined],
  ])('should answer "%s" for %p', (kind, error) => {
    expect(classifyKeyCheckError(error)).toBe(kind);
  });
});

describe('runKeyCheck', () => {
  const denied = () => Promise.reject(new PermissionDenied('x'));

  it('should make the calls one after another, never in parallel', async () => {
    const events: string[] = [];
    const slow = (name: string, end: () => Promise<unknown>) => async () => {
      events.push(`${name} starts`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`${name} ends`);
      return end();
    };
    const check: KeyCheck = {
      liveness: { call: slow('liveness', async () => ({})), permission: 'R' },
      mustFail: [
        { call: slow('first', denied), permissions: ['A'] },
        { call: slow('second', denied), permissions: ['B'] },
      ],
    };

    await expect(runKeyCheck(check)).resolves.toEqual({ status: 'accepted' });
    expect(events).toEqual([
      'liveness starts',
      'liveness ends',
      'first starts',
      'first ends',
      'second starts',
      'second ends',
    ]);
  });

  it('should name a permission once when two calls prove it', async () => {
    await expect(
      runKeyCheck({
        liveness: { call: async () => ({}), permission: 'R' },
        mustFail: [
          { call: async () => ({}), permissions: ['A', 'B'] },
          { call: async () => ({}), permissions: ['B', 'C'] },
        ],
      }),
    ).resolves.toEqual({ status: 'tooBroad', permissions: ['A', 'B', 'C'] });
  });
});
