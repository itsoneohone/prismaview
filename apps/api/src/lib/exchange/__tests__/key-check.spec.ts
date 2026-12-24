import { Logger } from '@nestjs/common';
import {
  AccountNotEnabled,
  AccountSuspended,
  AuthenticationError,
  BadResponse,
  CancelPending,
  ChecksumError,
  DDoSProtection,
  ExchangeError,
  ExchangeNotAvailable,
  InvalidNonce,
  InvalidOrder,
  NetworkError,
  OnMaintenance,
  OperationFailed,
  PermissionDenied,
  RateLimitExceeded,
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
    ['unreachable', new DDoSProtection('x')],
    ['unreachable', new RateLimitExceeded('x')],
    ['unreachable', new InvalidNonce('x')],
    ['unreachable', new ChecksumError('x')],
    // The parent class of NetworkError: how ccxt reports some "server busy" answers
    ['unreachable', new OperationFailed('x')],
    ['other', new CancelPending('x')],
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

  it.each([
    [
      'Bitstamp',
      'bitstamp {"status": "error", "reason": "API key not found", "code": "API0001", "key": "secret"}',
      'AuthenticationError "API0001 / API key not found"',
    ],
    [
      'Bitstamp, by request field',
      'bitstamp {"status": "error", "reason": {"amount": ["Ensure this value is greater than 0."], "__all__": ["Order could not be placed."], "price": [""]}, "code": "", "key": "secret"}',
      'AuthenticationError "amount: Ensure this value is greater than 0. / Order could not be placed."',
    ],
    [
      'Binance',
      'binance {"code":-2015,"msg":"Invalid API-key, IP, or permissions for action.","key":"secret"}',
      'AuthenticationError "-2015 / Invalid API-key, IP, or permissions for action."',
    ],
  ])(
    "should log %s's code and reason from ccxt's error, and no other field",
    async (_exchange, message, logged) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      const error = new AuthenticationError(message);

      await runKeyCheck({
        liveness: { call: () => Promise.reject(error), permission: 'R' },
        mustFail: [],
      });
      const calls = warnSpy.mock.calls;
      warnSpy.mockRestore();

      expect(calls).toEqual([[`A key check call failed: ${logged}`]]);
    },
  );

  it('should leave out an answer that is not a short code or reason', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    const error = new AuthenticationError(
      'bitstamp {"reason": "key=\\"abc\\" not found"}',
    );

    await runKeyCheck({
      liveness: { call: () => Promise.reject(error), permission: 'R' },
      mustFail: [],
    });
    const calls = warnSpy.mock.calls;
    warnSpy.mockRestore();

    expect(calls).toEqual([['A key check call failed: AuthenticationError']]);
  });

  it.each(['liveness', 'must-fail'])(
    'should log an unreachable exchange in the %s call, without the error text',
    async (failing) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      const timeout = () => Promise.reject(new RequestTimeout('secret text'));

      const result = await runKeyCheck({
        liveness: {
          call: failing === 'liveness' ? timeout : async () => ({}),
          permission: 'R',
        },
        mustFail: [
          // On, but an exchange that cannot be reached wins
          { call: async () => ({}), permissions: ['A'] },
          { call: timeout, permissions: ['B'] },
        ],
      });
      const logged = JSON.stringify(warnSpy.mock.calls);
      warnSpy.mockRestore();

      expect(result).toEqual({ status: 'unreachable' });
      expect(logged).toContain('RequestTimeout');
      expect(logged).not.toContain('secret text');
    },
  );

  it.each(['liveness', 'must-fail'])(
    'should never accept a key on "server busy" in the %s call',
    async (failing) => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      const busy = () => Promise.reject(new OperationFailed('x'));

      const result = await runKeyCheck({
        liveness: {
          call: failing === 'liveness' ? busy : async () => ({}),
          permission: 'R',
        },
        mustFail: [{ call: busy, permissions: ['A'] }],
      });
      warnSpy.mockRestore();

      expect(result).toEqual({ status: 'unreachable' });
    },
  );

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
