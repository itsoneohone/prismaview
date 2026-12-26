import { createRequire } from 'node:module';
import { faker } from '@faker-js/faker';
import { HttpException, Logger } from '@nestjs/common';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import {
  AccountNotEnabled,
  AuthenticationError,
  Dictionary,
  ExchangeError,
  MarketInterface,
  PermissionDenied,
  RequestTimeout,
} from 'ccxt';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { BitstampExchange } from 'src/lib/exchange/bitstamp-exchange';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import { KrakenExchange } from 'src/lib/exchange/kraken-exchange';
import {
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenKeyInfo,
  krakenKeyPrivateFields,
  krakenOrdersPage,
} from 'src/lib/exchange/stubs';

// What Binance answers for a key that can only read. The fields are those of its docs:
// developers.binance.com/docs/wallet/account/api-key-permission (read 2026-12-23)
const binanceReadOnlyKey = {
  ipRestrict: false,
  createTime: 1698645219000,
  enableReading: true,
  enableWithdrawals: false,
  enableInternalTransfer: false,
  enableMargin: false,
  enableFutures: false,
  permitsUniversalTransfer: false,
  enableVanillaOptions: false,
  enableFixApiTrade: false,
  enableFixReadOnly: false,
  enableSpotAndMarginTrading: false,
  enablePortfolioMarginTrading: false,
};

// The endpoint of a request: what follows the version for Bitstamp, else the last part
const endpointOf = (url: string): string => {
  const { pathname } = new URL(url);
  const [, bitstampEndpoint] = pathname.split('/api/v2/');
  return (
    bitstampEndpoint?.replace(/\/$/, '') ??
    pathname.split('/').filter(Boolean).pop()
  );
};

// What Bitstamp answers when the key lacks the permission for a call
const bitstampNoPermission = {
  status: 'error',
  reason: 'No permission found',
  code: 'API0003',
};
// The calls that a Bitstamp key must be denied, with the permission each one stands for
const bitstampMustFail: Record<string, string> = {
  account_balances: 'Account balance',
  cancel_order: 'Cancel orders',
  'open_orders/all': 'Open orders',
  'withdrawal-requests': 'Withdrawal requests',
  'buy/btcusd': 'Buy limit order',
  'buy/market/btcusd': 'Buy market order',
  'buy/instant/btcusd': 'Buy instant order',
  'sell/btcusd': 'Sell limit order',
  'sell/market/btcusd': 'Sell market order',
  'sell/instant/btcusd': 'Sell instant order',
  btc_withdrawal: 'Create crypto withdrawals',
  'transfer-to-main': 'Transfer to main account',
  'transfer-from-main': 'Transfer from main account',
};

describe('Exchanges', () => {
  describe('ExchangeFactory', () => {
    it('should create a KrakenExchange when requesting KRAKEN', () => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.uuid(),
        secret: faker.string.uuid(),
      };
      const krakenExchange = ExchangeFactory.create(exchangeData);

      expect(krakenExchange.getName()).toEqual(exchangeData.exchange);
      expect(krakenExchange).toBeInstanceOf(KrakenExchange);
    });

    it('should throw a clear error naming an unknown exchange', () => {
      const exchangeData = {
        userId: 1,
        accessKeyId: 1,
        exchange: 'UNKNOWN_EXCHANGE' as ExchangeNameEnum,
        key: faker.string.uuid(),
        secret: faker.string.uuid(),
      } satisfies GetExchangeDto;

      expect(() => ExchangeFactory.create(exchangeData)).toThrow(
        'Unsupported exchange: UNKNOWN_EXCHANGE',
      );
    });
  });

  describe('BaseExchange.loadMarkets', () => {
    let krakenExchange: KrakenExchange;

    beforeEach(() => {
      krakenExchange = new KrakenExchange({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should not reload when the markets dictionary is already loaded', async () => {
      // ccxt types `markets` as `Dictionary<any> | undefined`: an object keyed by symbol.
      const loadedMarkets = {
        'BTC/USD': { id: 'XXBTZUSD', symbol: 'BTC/USD' },
      } as unknown as Dictionary<MarketInterface>;
      krakenExchange.exchange.markets = loadedMarkets;
      const loadSpy = jest
        .spyOn(krakenExchange.exchange, 'loadMarkets')
        .mockResolvedValue({});

      await expect(krakenExchange.loadMarkets()).resolves.toBe(loadedMarkets);
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('should load the markets when none are loaded yet', async () => {
      krakenExchange.exchange.markets = undefined;
      const fetchedMarkets = {
        'BTC/USD': { id: 'XXBTZUSD', symbol: 'BTC/USD' },
      } as unknown as Dictionary<MarketInterface>;
      const loadSpy = jest
        .spyOn(krakenExchange.exchange, 'loadMarkets')
        .mockResolvedValue(fetchedMarkets);

      await expect(krakenExchange.loadMarkets()).resolves.toBe(fetchedMarkets);
      expect(loadSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('KrakenExchange', () => {
    let krakenExchange: KrakenExchange;
    let networkSpy: jest.SpyInstance;
    let spies: Record<CheckCall, jest.SpyInstance>;

    type CheckCall = 'privatePostClosedOrders' | 'privatePostGetApiKeyInfo';

    const denied = () =>
      new PermissionDenied('kraken {"error":["EGeneral:Permission denied"]}');

    beforeEach(() => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      };
      krakenExchange = new KrakenExchange(exchangeData);

      // Every request of ccxt goes through `fetch`: a call that is not stubbed ends here
      networkSpy = jest
        .spyOn(krakenExchange.exchange, 'fetch')
        .mockRejectedValue(new Error('A test tried to reach the exchange'));

      // A key that can only read trades
      const stub = (call: CheckCall) =>
        jest.spyOn(krakenExchange.exchange, call);
      spies = {
        privatePostClosedOrders: stub(
          'privatePostClosedOrders',
        ).mockResolvedValue({ error: [], result: { closed: {}, count: 0 } }),
        privatePostGetApiKeyInfo: stub(
          'privatePostGetApiKeyInfo',
        ).mockResolvedValue(krakenKeyInfo()),
      };
    });

    afterEach(() => {
      // The check catches errors, so the guard above has to be asserted here
      const requests = networkSpy.mock.calls.length;
      jest.restoreAllMocks();
      expect(requests).toBe(0);
    });

    const expectOnlyLiveness = () => {
      expect(spies.privatePostClosedOrders).toHaveBeenCalledTimes(1);
      expect(spies.privatePostGetApiKeyInfo).not.toHaveBeenCalled();
    };

    it('should refuse the key if the credentials are invalid', async () => {
      // Stub the underlying ccxt call so no network request is made: the
      // exchange refuses the credentials with an authentication error.
      spies.privatePostClosedOrders.mockRejectedValue(
        new AuthenticationError('kraken {"error":["EAPI:Invalid key"]}'),
      );

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'wrongKey',
      });
      expectOnlyLiveness();
    });

    it('should refuse the key if the secret is wrong', async () => {
      // ccxt does not map this Kraken error, so it is a plain ExchangeError
      spies.privatePostClosedOrders.mockRejectedValue(
        new ExchangeError('kraken {"error":["EAPI:Invalid signature"]}'),
      );

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'wrongKey',
      });
      expectOnlyLiveness();
    });

    it('should accept a key that can only read trades', async () => {
      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'accepted',
        missingLedgerPermission: 'Query ledger entries',
      });
      for (const spy of Object.values(spies)) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
    });

    it('should accept a key without the WebSocket permission', async () => {
      const tokenSpy = jest
        .spyOn(krakenExchange.exchange, 'privatePostGetWebSocketsToken')
        .mockRejectedValue(denied());

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'accepted',
        missingLedgerPermission: 'Query ledger entries',
      });
      expect(tokenSpy).not.toHaveBeenCalled();
    });

    it('should name the permission to turn on if the key cannot read closed orders', async () => {
      spies.privatePostClosedOrders.mockRejectedValue(denied());

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'cannotReadTrades',
        permission: 'Query closed orders & trades',
      });
      expectOnlyLiveness();
    });

    // Kraken answers "EGeneral:Invalid arguments" to a window in 2010 (seen with a real key)
    it('should ask for closed orders without a window', async () => {
      await krakenExchange.validateCredentials();

      expect(spies.privatePostClosedOrders.mock.calls).toEqual([[]]);
    });

    // Not as a permission that is missing: the call before it has just read the trades. How
    // each class of error ends is tested by its Kraken text below
    it.each<[string, unknown, string]>([
      ['"permission denied"', denied(), 'wrongKey'],
      // Extends PermissionDenied, but is not "permission denied"
      ['AccountNotEnabled', new AccountNotEnabled('kraken'), 'wrongKey'],
      ['a plain Error', new Error('PermissionDenied'), 'wrongKey'],
      ['a timeout', new RequestTimeout('kraken timed out'), 'unreachable'],
    ])(
      'should not accept the key when its permissions cannot be read: %s',
      async (_name, error, status) => {
        spies.privatePostGetApiKeyInfo.mockRejectedValue(error);

        await expect(krakenExchange.validateCredentials()).resolves.toEqual({
          status,
        });
        expect(spies.privatePostGetApiKeyInfo).toHaveBeenCalledTimes(1);
      },
    );

    it('should not accept the key if Kraken cannot be reached', async () => {
      spies.privatePostClosedOrders.mockRejectedValue(
        new RequestTimeout('kraken timed out'),
      );

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'unreachable',
      });
      expectOnlyLiveness();
    });
  });

  // Kraken answers HTTP 200 with its errors in the body. Here only the transport is faked:
  // the body goes through ccxt's own response handling.
  describe('KrakenExchange key check on Kraken response bodies', () => {
    const permissionDenied = 'EGeneral:Permission denied';
    // Kraken's endpoint => the error it answers with (none: success)
    const readOnlyKey: Record<string, string | undefined> = {
      ClosedOrders: undefined,
      GetApiKeyInfo: undefined,
    };
    const results: Record<string, object> = {
      ClosedOrders: { error: [], result: { closed: {}, count: 0 } },
      GetApiKeyInfo: krakenKeyInfo(),
    };

    const check = async (answers: Record<string, string | undefined>) => {
      const krakenExchange = new KrakenExchange({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
      const { exchange } = krakenExchange;
      exchange.enableRateLimit = false;
      const endpoints: string[] = [];
      jest
        .spyOn(exchange, 'fetch')
        .mockImplementation(async (url, method, headers, body) => {
          const endpoint = url.split('/').pop();
          endpoints.push(endpoint);
          const error = answers[endpoint];
          return exchange.handleRestResponse(
            new Response(
              JSON.stringify(error ? { error: [error] } : results[endpoint]),
            ),
            url,
            method,
            headers,
            body,
          );
        });
      const result = await krakenExchange.validateCredentials();
      return { result, endpoints };
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should accept a key that can only read trades, with these two calls', async () => {
      await expect(check(readOnlyKey)).resolves.toEqual({
        result: {
          status: 'accepted',
          missingLedgerPermission: 'Query ledger entries',
        },
        endpoints: Object.keys(readOnlyKey),
      });
    });

    it.each([
      ['EAPI:Invalid key', { status: 'wrongKey' }],
      ['EAPI:Invalid signature', { status: 'wrongKey' }],
      [
        permissionDenied,
        {
          status: 'cannotReadTrades',
          permission: 'Query closed orders & trades',
        },
      ],
      ['EService:Unavailable', { status: 'unreachable' }],
      // Kraken refused the app's request: not the key's fault
      ['EGeneral:Invalid arguments', { status: 'appError' }],
    ])('should stop at closed orders on "%s"', async (error, result) => {
      await expect(
        check({ ...readOnlyKey, ClosedOrders: error }),
      ).resolves.toEqual({ result, endpoints: ['ClosedOrders'] });
    });

    it("should log Kraken's answer when it refuses the app's request", async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockReturnValue();

      await check({
        ...readOnlyKey,
        ClosedOrders: 'EGeneral:Invalid arguments',
      });

      expect(errorSpy).toHaveBeenCalledWith(
        'A key check call failed: BadRequest "EGeneral:Invalid arguments" (the exchange refused the request itself)',
      );
    });

    it('should log every check of an accepted key, in order', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check(readOnlyKey);

      expect(logSpy.mock.calls.map(([line]) => line)).toEqual([
        'Check 1 of 12: "Query closed orders & trades" must be on: the call went through, passed',
        'Check 2 of 12: Kraken must list the permissions of the key: the call went through, passed',
        'Check 3 of 12: "Query closed orders & trades" must be on: Kraken lists it, passed',
        'Check 4 of 12: "Query Funds" must be off: Kraken does not list it, passed',
        'Check 5 of 12: "Deposit" must be off: Kraken does not list it, passed',
        'Check 6 of 12: "Withdraw" must be off: Kraken does not list it, passed',
        'Check 7 of 12: "Earn" must be off: Kraken does not list it, passed',
        'Check 8 of 12: "Create & modify orders" must be off: Kraken does not list it, passed',
        'Check 9 of 12: "Cancel & close orders" must be off: Kraken does not list it, passed',
        'Check 10 of 12: "Add withdrawal addresses" must be off: Kraken does not list it, passed',
        'Check 11 of 12: "Update withdrawal addresses" must be off: Kraken does not list it, passed',
        'Check 12 of 12: any permission that this app does not know must be off: Kraken lists none, passed',
      ]);
    });

    it("should log Kraken's answer for a wrong key", async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();

      await check({ ...readOnlyKey, ClosedOrders: 'EAPI:Invalid signature' });

      expect(warnSpy).toHaveBeenCalledWith(
        'A key check call failed: ExchangeError "EAPI:Invalid signature"',
      );
    });

    it('should leave out of the log an answer that is not an error code', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();

      await check({
        ...readOnlyKey,
        ClosedOrders: 'EAPI:Invalid key="abc+def"',
      });

      expect(warnSpy).toHaveBeenCalledWith(
        'A key check call failed: ExchangeError',
      );
    });

    // The last two are not in ccxt's table of Kraken errors
    describe.each([
      'EService:Unavailable',
      'EService:Busy',
      'EGeneral:Internal error',
      'EAPI:Rate limit exceeded',
      'EAPI:Invalid nonce',
      'EService:Timeout',
      'EService:Deadline elapsed',
    ])('on the outage "%s"', (error) => {
      it.each(Object.keys(readOnlyKey))(
        'should say that Kraken could not be reached, in %s',
        async (endpoint) => {
          const { result } = await check({ ...readOnlyKey, [endpoint]: error });

          expect(result).toEqual({ status: 'unreachable' });
        },
      );
    });

    // The classes of key-check.ts, as Binance's list call maps them
    it.each([
      ['EAPI:Invalid key', 'wrongKey', 'warn', 'AuthenticationError'],
      ['EAPI:Invalid signature', 'wrongKey', 'warn', 'ExchangeError'],
      ['EGeneral:Invalid arguments', 'appError', 'error', 'BadRequest'],
      ['EService:Unavailable', 'unreachable', 'warn', 'ExchangeNotAvailable'],
    ] as const)(
      'should end the check, and log why, when the list is refused with "%s"',
      async (error, status, level, errorClass) => {
        const spy = jest.spyOn(Logger.prototype, level).mockReturnValue();

        await expect(
          check({ ...readOnlyKey, GetApiKeyInfo: error }),
        ).resolves.toEqual({
          result: { status },
          endpoints: ['ClosedOrders', 'GetApiKeyInfo'],
        });
        expect(spy.mock.calls).toEqual([
          [expect.stringContaining(`${errorClass} "${error}"`)],
        ]);
      },
    );

    it('should log a denied list, and not say that the key cannot read trades', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      const { result } = await check({
        ...readOnlyKey,
        GetApiKeyInfo: permissionDenied,
      });

      expect(result).toEqual({ status: 'wrongKey' });
      expect(logSpy.mock.calls.map(([line]) => line)).toEqual([
        'Check 1 of 12: "Query closed orders & trades" must be on: the call went through, passed',
        'Check 2 of 12: Kraken must list the permissions of the key: the exchange denied the permission, failed',
      ]);
    });
  });

  // Only the request function is faked. The result goes through `assertKeyAccepted`, to test
  // the HTTP answer that the user gets
  describe('KrakenExchange key check on the list of permissions', () => {
    const TRADES = 'query-closed-trades';
    // Kraken's name => its words. Written out; the words are those of the table in the README
    const refused: [string, string][] = [
      ['query-funds', 'Query Funds'],
      ['add-funds', 'Deposit'],
      ['withdraw-funds', 'Withdraw'],
      ['earn-funds', 'Earn'],
      ['modify-trades', 'Create & modify orders'],
      ['close-trades', 'Cancel & close orders'],
      ['add-withdraw-address', 'Add withdrawal addresses'],
      ['update-withdraw-address', 'Update withdrawal addresses'],
    ];
    const allowed = [
      'query-ledger',
      'query-open-trades',
      'export-data',
      'create-ws-token',
    ];
    const UNKNOWN = 'permissions that this app does not know';
    let logSpies: jest.SpyInstance[];

    beforeEach(() => {
      logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
        (level) => jest.spyOn(Logger.prototype, level).mockReturnValue(),
      );
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const check = async (keyInfo: FakeAnswer) => {
      const client = new KrakenExchange({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.KRAKEN,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
      const requests = fakeNetwork(client.exchange, {
        ClosedOrders: jsonAnswer(krakenOrdersPage({})),
        GetApiKeyInfo: keyInfo,
      });
      const result = await client.validateCredentials();
      let error: HttpException;
      try {
        assertKeyAccepted(result);
      } catch (err) {
        error = err;
      }
      const log = logSpies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
      const answer = JSON.stringify([result, error?.getResponse()]);
      // Whatever the answer, nothing in it but the permissions is ever shown
      for (const value of Object.values(krakenKeyPrivateFields).flat()) {
        expect(answer).not.toContain(value);
        expect(log).not.toContain(value);
      }
      expect(requests.map(({ endpoint }) => endpoint)).toEqual([
        'ClosedOrders',
        'GetApiKeyInfo',
      ]);
      return { result, error, answer, log };
    };
    const checkList = (permissions: unknown) =>
      check(jsonAnswer(krakenKeyInfo(permissions)));

    it('should accept a key that can only read closed orders and trades', async () => {
      const { result } = await checkList([TRADES]);

      expect(result).toEqual({
        status: 'accepted',
        missingLedgerPermission: 'Query ledger entries',
      });
    });

    it.each(allowed)('should accept a key that also has %s', async (name) => {
      const { result } = await checkList([name, TRADES]);

      // What the sync needs to know, so that it does not ask for the list again
      expect(result).toEqual({
        status: 'accepted',
        ...(name !== 'query-ledger' && {
          missingLedgerPermission: 'Query ledger entries',
        }),
      });
    });

    it('should accept a key with every permission that may be on, some listed twice', async () => {
      const { result } = await checkList([...allowed, TRADES, ...allowed]);

      expect(result).toEqual({ status: 'accepted' });
    });

    it.each(refused)(
      'should refuse a key with %s, and name it "%s"',
      async (name, words) => {
        const { result, error, log } = await checkList([TRADES, name]);

        expect(result).toEqual({ status: 'tooBroad', permissions: [words] });
        expect(error.getStatus()).toBe(403);
        expect(error.message).toBe(
          `The provided API key can do more than read your trades. Make sure these permissions are turned off: "${words}". See "Exchange key permissions" in the README.`,
        );
        expect(log).toContain(
          `"${words}" must be off: Kraken lists it, failed`,
        );
        // Of the twelve checks, only that one fails
        expect(log.match(/, failed$/gm)).toHaveLength(1);
        expect(log.match(/, passed$/gm)).toHaveLength(11);
      },
    );

    it.each([
      ['with', [TRADES]],
      ['without', []],
    ])(
      'should name every permission to turn off, once, %s query-closed-trades',
      async (_name, trades) => {
        const names = refused.map(([name]) => name);
        const { result } = await checkList([
          ...names,
          'new-permission',
          ...trades,
          ...names,
          'new-permission',
        ]);

        expect(result).toEqual({
          status: 'tooBroad',
          permissions: [...refused.map(([, words]) => words), 'new-permission'],
        });
      },
    );

    it.each([
      ['an empty list', []],
      ['a list without query-closed-trades', allowed],
    ])('should ask to turn on the trades for %s', async (_name, list) => {
      const { result, error, log } = await checkList(list);

      expect(result).toEqual({
        status: 'cannotReadTrades',
        permission: 'Query closed orders & trades',
      });
      expect(error.getStatus()).toBe(403);
      expect(log).toContain(
        'Check 3 of 12: "Query closed orders & trades" must be on: Kraken does not list it, failed',
      );
    });

    // The last ones are found on every plain object
    it.each([
      'trade-futures-2',
      'new_permission',
      'a'.repeat(40),
      'constructor',
      '__proto__',
    ])('should refuse an unknown permission by its name: %s', async (name) => {
      const { result, error, log } = await checkList([TRADES, name]);

      expect(result).toEqual({ status: 'tooBroad', permissions: [name] });
      expect(error.getStatus()).toBe(403);
      expect(log).toContain(
        `Check 12 of 12: any permission that this app does not know must be off: Kraken lists "${name}", failed`,
      );
    });

    it.each([
      ['spaces and capitals', 'Odd Text'],
      ['more than 40 characters', 'odd'.repeat(20)],
      ['a line break at the end', 'odd-text\n'],
      ['markup', '<b>odd</b>'],
      // Names are compared exactly
      ['an allowed name in capitals', 'QUERY-LEDGER'],
      ['an allowed name with a space', ' query-ledger'],
      ['no text at all', ''],
    ])(
      'should refuse an unknown name with %s, without showing it',
      async (_name, name) => {
        const { result, error, answer, log } = await checkList([TRADES, name]);

        expect(result).toEqual({ status: 'tooBroad', permissions: [UNKNOWN] });
        expect(error.getStatus()).toBe(403);
        expect(log).toContain(`Kraken lists "${UNKNOWN}", failed`);
        if (name) {
          expect(answer).not.toContain(name.trim());
          expect(log).not.toContain(name.trim());
        }
      },
    );

    it('should name every one of many unknown permissions', async () => {
      const names = Array.from({ length: 5000 }, (_, i) => `new-${i}`);
      const { result, error, log } = await checkList([TRADES, ...names]);

      const quoted = names.map((name) => `"${name}"`).join(', ');
      expect(result).toEqual({ status: 'tooBroad', permissions: names });
      expect(error.getStatus()).toBe(403);
      expect(error.message).toContain(`turned off: ${quoted}.`);
      expect(log).toContain(`Kraken lists ${quoted}, failed`);
    });

    it.each<[string, object]>([
      ['no result', { error: [] }],
      ['a result that is not an object', { error: [], result: 'x' }],
      ['no permissions', { error: [], result: krakenKeyPrivateFields }],
      ['null for a list', krakenKeyInfo(null)],
      // Looks like a list to `length`, `includes` and the spread
      ['a text for a list', krakenKeyInfo(TRADES)],
      ['an object for a list', krakenKeyInfo({ [TRADES]: true })],
      ['a number in the list', krakenKeyInfo([TRADES, 1])],
      ['a null in the list', krakenKeyInfo([TRADES, null])],
      ['a list in the list', krakenKeyInfo([[TRADES]])],
    ])('should answer 502 to %s', async (_name, body) => {
      const { result, error, log } = await check(jsonAnswer(body));

      expect(result).toEqual({ status: 'unreachable' });
      expect(error.getStatus()).toBe(502);
      expect(log).toContain('A key check call failed: ExchangeNotAvailable');
      expect(log).toContain(
        'Check 2 of 12: Kraken must list the permissions of the key: no answer from the exchange, failed',
      );
    });
  });

  // Only the request function is faked, so ccxt builds and signs each request and reads each
  // answer. The result goes through `assertKeyAccepted`, to test the HTTP answer.
  describe('BitstampExchange key check', () => {
    type Answer = (signal: AbortSignal) => Promise<Response>;
    const json =
      (body: unknown, status = 200): Answer =>
      async () =>
        new Response(JSON.stringify(body), { status });

    const endpoints = Object.keys(bitstampMustFail);
    const zeroAmountEndpoints = endpoints.slice(4);
    const denied = json(bitstampNoPermission, 403);
    const readOnlyKey: Record<string, Answer> = {
      user_transactions: json([]),
      ...Object.fromEntries(endpoints.map((endpoint) => [endpoint, denied])),
    };
    const invalidAmount = json(
      {
        status: 'error',
        reason: {
          amount: ['Ensure this value is greater than 0.'],
        },
        // Not a field of the reason: it never goes to the log
        detail: 'secret text',
      },
      400,
    );

    let unexpected: string[];

    const createClient = () =>
      new BitstampExchange({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.BITSTAMP,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });

    const check = async (
      answers: Record<string, Answer>,
      client = createClient(),
    ) => {
      const requests: { endpoint: string; method: string; body: string }[] = [];
      Object.assign(client.exchange, {
        enableRateLimit: false,
        timeout: 20,
        fetchImplementation: (url: string, { method, body, signal }) => {
          const endpoint = endpointOf(url);
          requests.push({ endpoint, method, body });
          if (!answers[endpoint]) {
            unexpected.push(endpoint);
            throw new Error(`A test tried to call ${endpoint}`);
          }
          return answers[endpoint](signal);
        },
      });
      const result = await client.validateCredentials();
      let error: HttpException;
      try {
        assertKeyAccepted(result);
      } catch (err) {
        error = err;
      }
      expect(error?.message ?? '').not.toContain('secret text');
      return {
        result,
        error,
        requests,
        called: requests.map(({ endpoint }) => endpoint),
      };
    };

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      unexpected = [];
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    });
    afterEach(() => {
      const logged = JSON.stringify(warnSpy.mock.calls);
      jest.restoreAllMocks();
      expect(logged).not.toContain('secret text');
      // The check catches errors, so a call that has no answer is asserted here
      expect(unexpected).toEqual([]);
    });

    it('should accept a key with only user transactions, with these fourteen calls', async () => {
      // The markets are not loaded here, so a call that loads them would be seen
      const { result, error, called } = await check(readOnlyKey);

      expect(endpoints).toHaveLength(13);
      expect(result).toEqual({ status: 'accepted' });
      expect(error).toBeUndefined();
      expect(called).toEqual(['user_transactions', ...endpoints]);
    });

    it('should log every check of an accepted key, in order', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check(readOnlyKey);

      expect(logSpy.mock.calls.map(([line]) => line)).toEqual([
        'Check 1 of 14: "User transactions" must be on: the call went through, passed',
        ...Object.values(bitstampMustFail).map(
          (permission, index) =>
            `Check ${index + 2} of 14: "${permission}" must be off: the exchange denied the permission, passed`,
        ),
      ]);
    });

    it('should log each call that must be denied but went through', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check({ ...readOnlyKey, 'open_orders/all': json([]) });

      expect(logSpy).toHaveBeenCalledWith(
        'Check 4 of 14: "Open orders" must be off: the call went through, failed',
      );
    });

    it('should accept a key of a user who has transactions', async () => {
      const { result } = await check({
        ...readOnlyKey,
        user_transactions: json([
          { id: 1234567894, type: '2', datetime: '2018-09-08 09:00:31' },
        ]),
      });

      expect(result).toEqual({ status: 'accepted' });
    });

    it('should read "No permission found" in an HTTP 200 answer as well', async () => {
      const inOk = json({ error: 'No permission found' });
      const { result } = await check({
        ...Object.fromEntries(endpoints.map((endpoint) => [endpoint, inOk])),
        user_transactions: json([]),
      });

      expect(result).toEqual({ status: 'accepted' });
    });

    it('should send amount 0 in each of the nine calls, and nothing else that matters', async () => {
      const { requests } = await check(readOnlyKey);
      const sent = Object.fromEntries(
        requests.map(({ endpoint, method, body }) => {
          expect(method).toBe('POST');
          return [endpoint, body];
        }),
      );

      expect(zeroAmountEndpoints).toHaveLength(9);
      for (const endpoint of zeroAmountEndpoints) {
        expect(new URLSearchParams(sent[endpoint]).getAll('amount')).toEqual([
          '0',
        ]);
      }
      const transfer = 'amount=0&currency=BTC&subAccount=0';
      expect(sent).toEqual({
        user_transactions: 'limit=1',
        // What ccxt sends when there is nothing to send
        account_balances: 'foo=bar',
        cancel_order: 'id=0',
        'open_orders/all': 'foo=bar',
        'withdrawal-requests': 'foo=bar',
        // No price in the limit orders
        'buy/btcusd': 'amount=0',
        'buy/market/btcusd': 'amount=0',
        'buy/instant/btcusd': 'amount=0',
        'sell/btcusd': 'amount=0',
        'sell/market/btcusd': 'amount=0',
        'sell/instant/btcusd': 'amount=0',
        btc_withdrawal: 'amount=0&address=1111111111111111111114oLvT2',
        'transfer-to-main': transfer,
        'transfer-from-main': transfer,
      });
    });

    it('should not use the calls of ccxt that could place, move or cancel for real', async () => {
      const client = createClient();
      const spies = (
        [
          'createOrder',
          'withdraw',
          'transfer',
          'cancelOrder',
          'cancelAllOrders',
          'privatePostCancelAllOrders',
          'privatePostWebsocketsToken',
          'loadMarkets',
        ] as const
      ).map((method) =>
        jest
          .spyOn(client.exchange, method)
          .mockRejectedValue(new Error('Must not be called')),
      );

      const { result } = await check(readOnlyKey, client);

      expect(result).toEqual({ status: 'accepted' });
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it.each([
      [
        'an unknown key',
        json({ status: 'error', reason: 'API key not found', code: 'API0001' }),
      ],
      [
        'a wrong secret',
        json(
          { status: 'error', reason: 'Invalid signature', code: 'API0005' },
          403,
        ),
      ],
      [
        'an error that ccxt does not know',
        // Its reason goes to the log; other fields of the body do not
        json({ error: 'Something new', detail: 'secret text' }),
      ],
      // ccxt gives the next three the class PermissionDenied
      [
        'an IP address that is not allowed',
        json({ status: 'error', reason: 'IP address not allowed' }, 403),
      ],
      ['a frozen account', json({ error: 'Your account is frozen' }, 403)],
      [
        'missing tax data',
        json({
          error:
            'Please update your profile with your FATCA information, before using API.',
        }),
      ],
    ])(
      'should answer 403 on %s, after one call',
      async (_name, user_transactions) => {
        const { result, error, called } = await check({
          ...readOnlyKey,
          user_transactions,
        });

        expect(result).toEqual({ status: 'wrongKey' });
        expect(error.getStatus()).toBe(403);
        expect(called).toEqual(['user_transactions']);
      },
    );

    it('should ask to turn on user transactions if the key cannot read them', async () => {
      const { error, called } = await check({
        ...readOnlyKey,
        user_transactions: denied,
      });

      expect(error.getStatus()).toBe(403);
      expect(error.message).toContain(
        'Turn on this permission: "User transactions".',
      );
      expect(called).toEqual(['user_transactions']);
    });

    it.each([
      ['an object', {}],
      ['a token', { token: 'token', valid_sec: 60 }],
      ['a text', 'x'],
      ['a list of texts', ['x']],
      ['a list of lists', [[]]],
      ['a list of other objects', [{ message: 'proxy' }]],
    ])(
      'should not take %s for a list of transactions',
      async (_name, answer) => {
        const { result, called } = await check({
          ...readOnlyKey,
          user_transactions: json(answer),
        });

        expect(result).toEqual({ status: 'unreachable' });
        expect(called).toEqual(['user_transactions']);
      },
    );

    describe.each(Object.entries(bitstampMustFail))(
      'when %s is not denied',
      (endpoint, permission) => {
        const answers: [string, Answer][] = [
          ['success', json({ status: 'ok', id: 1 })],
          ['a list', json([])],
          [
            'an error that ccxt does not know',
            // Its reason goes to the log; other fields of the body do not
            json({ error: 'Something new', detail: 'secret text' }),
          ],
          [
            'a wrong signature',
            json({ status: 'error', reason: 'x', code: 'API0005' }, 403),
          ],
          // PermissionDenied for ccxt, but not about the permission
          ['a frozen account', json({ error: 'Your account is frozen' }, 403)],
          ['an invalid amount', invalidAmount],
          [
            'a minimum order size',
            json({
              status: 'error',
              reason: { __all__: ['Minimum order size is 10.0 USD.'] },
            }),
          ],
          ['an unknown order', json({ error: 'Order not found.' }, 404)],
        ];

        it.each(answers)(
          'should refuse the key and name the permission on %s',
          async (_name, answer) => {
            const { result, error, called } = await check({
              ...readOnlyKey,
              [endpoint]: answer,
            });

            expect(result).toEqual({
              status: 'tooBroad',
              permissions: [permission],
            });
            expect(error.getStatus()).toBe(403);
            expect(error.message).toContain(`turned off: "${permission}".`);
            // The calls after it are made all the same
            expect(called).toEqual(['user_transactions', ...endpoints]);
          },
        );
      },
    );

    it('should name every permission that is on, not only the first', async () => {
      const { error } = await check({
        ...readOnlyKey,
        ...Object.fromEntries(
          zeroAmountEndpoints.map((endpoint) => [endpoint, invalidAmount]),
        ),
        account_balances: json([]),
        cancel_order: json({ error: 'Order not found.' }),
        'open_orders/all': json([]),
        'withdrawal-requests': json([]),
      });

      expect(error.getStatus()).toBe(403);
      // The last one is the section of the README that the message points to
      expect(error.message.match(/"[^"]+"/g)).toEqual([
        ...Object.values(bitstampMustFail).map((name) => `"${name}"`),
        '"Exchange key permissions"',
      ]);
    });

    const outages: [string, Answer][] = [
      [
        'a network error',
        () =>
          Promise.reject(
            Object.assign(new Error('secret text'), { code: 'ECONNRESET' }),
          ),
      ],
      [
        'a timeout',
        (signal) =>
          new Promise((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(new DOMException('secret text', 'AbortError')),
            ),
          ),
      ],
      ['an outage', json({ error: 'secret text' }, 503)],
      [
        'maintenance in an HTTP 200 answer',
        json({
          error:
            "Bitstamp.net is under scheduled maintenance. We'll be back soon.",
        }),
      ],
    ];

    describe.each(['user_transactions', ...endpoints])('in %s', (endpoint) => {
      it.each(outages)('should answer 502 on %s', async (_name, answer) => {
        const { result, error, called } = await check({
          ...readOnlyKey,
          [endpoint]: answer,
        });

        expect(result).toEqual({ status: 'unreachable' });
        expect(error.getStatus()).toBe(502);
        // No retry, and nothing after it
        expect(called.at(-1)).toBe(endpoint);
        expect(new Set(called).size).toBe(called.length);
      });
    });

    it('should let an outage win over a permission already found on', async () => {
      const { error } = await check({
        ...readOnlyKey,
        account_balances: json([]),
        btc_withdrawal: outages[0][1],
      });

      expect(error.getStatus()).toBe(502);
    });
  });

  // Only the request function is faked: everything above it is ccxt's and ours
  describe('Key checks on answers that do not come from the API', () => {
    type Answer = () => Promise<Response>;
    const page =
      (body: string, status: number): Answer =>
      async () =>
        new Response(body, { status });
    const json = (body: unknown, status = 200) =>
      page(JSON.stringify(body), status);
    const withCode = (code: string) =>
      Object.assign(new Error('secret text'), { code });

    // By exchange: a key that is accepted
    const accepted: Record<string, Record<string, Answer>> = {
      [ExchangeNameEnum.KRAKEN]: {
        ClosedOrders: json({ error: [], result: { closed: {}, count: 0 } }),
        GetApiKeyInfo: json(krakenKeyInfo()),
      },
      [ExchangeNameEnum.BITSTAMP]: {
        user_transactions: json([]),
        ...Object.fromEntries(
          Object.keys(bitstampMustFail).map((endpoint) => [
            endpoint,
            json(bitstampNoPermission, 403),
          ]),
        ),
      },
      [ExchangeNameEnum.BINANCE]: {
        apiRestrictions: json(binanceReadOnlyKey),
      },
    };

    const check = async (
      exchange: ExchangeNameEnum,
      answers: Record<string, Answer>,
    ) => {
      const client = ExchangeFactory.create({
        userId: 1,
        accessKeyId: 1,
        exchange,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
      const requested: string[] = [];
      Object.assign(client.exchange, {
        enableRateLimit: false,
        fetchImplementation: (url: string, { headers }) => {
          // ccxt cannot handle a connection that drops during a compressed body
          expect(headers['Accept-Encoding']).toBe('identity');
          const endpoint = endpointOf(url);
          requested.push(endpoint);
          return answers[endpoint]();
        },
      });
      const before = [client.exchange.fetch, client.exchange.onRestResponse];
      const result = await client.validateCredentials();
      // The behaviour of the key check must end with it
      expect([client.exchange.fetch, client.exchange.onRestResponse]).toEqual(
        before,
      );
      return { result, requested };
    };

    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each(Object.keys(accepted))(
      'should accept a good %s key',
      async (exchange: ExchangeNameEnum) => {
        const { result, requested } = await check(exchange, accepted[exchange]);

        expect(result).toEqual({
          status: 'accepted',
          // Of Kraken only: the ledger of the others is not read
          ...(exchange === ExchangeNameEnum.KRAKEN && {
            missingLedgerPermission: 'Query ledger entries',
          }),
        });
        expect(requested).toEqual(Object.keys(accepted[exchange]));
      },
    );

    const html = '<!DOCTYPE HTML PUBLIC "x"><p>secret text</p>';
    const unusable: [string, Answer, string][] = [
      [
        'EHOSTUNREACH',
        () => Promise.reject(withCode('EHOSTUNREACH')),
        'EHOSTUNREACH',
      ],
      [
        'ENETUNREACH',
        () => Promise.reject(withCode('ENETUNREACH')),
        'ENETUNREACH',
      ],
      [
        'a connection dropped while the body is read',
        async () =>
          new Response(
            new ReadableStream({
              start: (controller) =>
                controller.error(
                  new TypeError('terminated', {
                    cause: withCode('UND_ERR_SOCKET'),
                  }),
                ),
            }),
          ),
        'UND_ERR_SOCKET',
      ],
      ['HTTP 523 with a page', page(html, 523), 'ExchangeNotAvailable'],
      ['HTTP 524 with a page', page('timeout', 524), 'ExchangeNotAvailable'],
      ['HTTP 523 with JSON', json({ title: 'x' }, 523), 'ExchangeNotAvailable'],
      ['a page with HTTP 200', page(html, 200), 'ExchangeNotAvailable'],
      ['an empty HTTP 200', page('', 200), 'ExchangeNotAvailable'],
      ['cut JSON', page('{"error":[],"resu', 200), 'ExchangeNotAvailable'],
      ['a page with HTTP 401', page(html, 401), 'ExchangeNotAvailable'],
    ];
    const calls = Object.entries(accepted).flatMap(([exchange, answers]) =>
      Object.keys(answers).map((endpoint) => [exchange, endpoint] as const),
    );

    describe.each(calls)('%s %s', (exchange: ExchangeNameEnum, endpoint) => {
      it.each(unusable)(
        'should say that the exchange could not be reached on %s',
        async (_name, answer, loggedAs) => {
          const { result, requested } = await check(exchange, {
            ...accepted[exchange],
            [endpoint]: answer,
          });

          expect(result).toEqual({ status: 'unreachable' });
          expect(requested.at(-1)).toBe(endpoint);
          expect(warnSpy).toHaveBeenCalledTimes(1);
          expect(errorSpy).not.toHaveBeenCalled();
          const logged = JSON.stringify(warnSpy.mock.calls);
          expect(logged).toContain(loggedAs);
          expect(logged).not.toContain('secret text');
        },
      );
    });

    it.each([
      ['no error list', { result: { closed: {} } }],
      ['an error that is not a list', { error: 'x', result: { closed: {} } }],
      ['no result', { error: [] }],
      ['another result', { error: [], result: {} }],
      [
        'closed orders that are not an object',
        { error: [], result: { closed: 'x' } },
      ],
      ['a list', []],
    ])(
      'should not accept a Kraken key on JSON with %s',
      async (_name, body) => {
        const { result, requested } = await check(ExchangeNameEnum.KRAKEN, {
          ...accepted[ExchangeNameEnum.KRAKEN],
          ClosedOrders: json(body),
        });

        expect(result).toEqual({ status: 'unreachable' });
        expect(requested).toEqual(['ClosedOrders']);
      },
    );

    it('should not judge a Kraken key by JSON that is not from the API', async () => {
      const { result } = await check(ExchangeNameEnum.KRAKEN, {
        ...accepted[ExchangeNameEnum.KRAKEN],
        GetApiKeyInfo: json({ message: 'proxy' }),
      });

      expect(result).toEqual({ status: 'unreachable' });
    });

    it('should log as an error a failure that no network code explains', async () => {
      const { result } = await check(ExchangeNameEnum.KRAKEN, {
        ...accepted[ExchangeNameEnum.KRAKEN],
        ClosedOrders: () => Promise.reject(new RangeError('secret text')),
      });

      expect(result).toEqual({ status: 'unreachable' });
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain('RangeError');
      expect(logged).not.toContain('secret text');
    });
  });

  // The key goes into a header, and undici (what ccxt sends with) refuses some characters
  // there before it connects. So this uses the real undici, but one that cannot connect.
  describe('Key checks with a key that cannot be sent', () => {
    const undici = createRequire(require.resolve('ccxt'))('undici');

    const check = async (exchange: ExchangeNameEnum, key: string) => {
      const client = ExchangeFactory.create({
        userId: 1,
        accessKeyId: 1,
        exchange,
        key,
        secret: faker.string.alphanumeric({ length: 24 }),
      });
      const connect = jest.fn((_options, callback) =>
        callback(
          Object.assign(new Error('No network in tests'), {
            code: 'ECONNREFUSED',
          }),
        ),
      );
      const dispatcher = new undici.Agent({ connect });
      const request = jest.fn((url: string, { method, headers, body }) =>
        undici.request(url, { method, headers, body, dispatcher }),
      );
      Object.assign(client.exchange, {
        enableRateLimit: false,
        fetchImplementation: request,
      });
      const result = await client.validateCredentials();
      let error: HttpException;
      try {
        assertKeyAccepted(result);
      } catch (err) {
        error = err;
      }
      return {
        status: error?.getStatus(),
        requests: request.mock.calls.length,
        connections: connect.mock.calls.length,
      };
    };

    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    describe.each([
      ExchangeNameEnum.KRAKEN,
      ExchangeNameEnum.BINANCE,
      ExchangeNameEnum.BITSTAMP,
    ])('%s', (exchange) => {
      it.each([
        ['a line break at the end', 'abc123\n'],
        ['a line break inside', 'abc\r\n123'],
        ['a zero-width space', 'abc\u200b123'],
      ])('should answer 403, not 502, to a key with %s', async (_name, key) => {
        await expect(check(exchange, key)).resolves.toEqual({
          status: 403,
          requests: 1,
          connections: 0,
        });
        const logged = JSON.stringify(warnSpy.mock.calls);
        expect(logged).toContain('UND_ERR_INVALID_ARG');
        expect(logged).not.toContain('abc');
      });

      it('should still answer 502 to a key that can be sent when the connection fails', async () => {
        await expect(check(exchange, 'abc123')).resolves.toEqual({
          status: 502,
          requests: 1,
          connections: 1,
        });
      });
    });
  });

  // Only the request function is faked, so ccxt signs the call and reads the answer. The
  // result goes through `assertKeyAccepted`, to test the HTTP answer that the user gets.
  describe('BinanceExchange key check', () => {
    const mustBeOff = [
      'enableWithdrawals',
      'enableInternalTransfer',
      'permitsUniversalTransfer',
      'enableSpotAndMarginTrading',
      'enableMargin',
      'enableFutures',
      'enableVanillaOptions',
      'enablePortfolioMarginTrading',
      'enableFixApiTrade',
    ];

    const check = async (
      answer: () => Promise<Response>,
      secret = faker.string.alphanumeric({ length: 24 }),
    ) => {
      const client = ExchangeFactory.create({
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.BINANCE,
        key: faker.string.alphanumeric({ length: 24 }),
        secret,
      });
      const requests: { method: string; path: string; signed: boolean }[] = [];
      Object.assign(client.exchange, {
        enableRateLimit: false,
        fetchImplementation: (url: string, { method }) => {
          const { pathname, searchParams } = new URL(url);
          requests.push({
            method,
            path: pathname,
            signed: searchParams.has('signature'),
          });
          return answer();
        },
      });
      const result = await client.validateCredentials();
      let error: HttpException;
      try {
        assertKeyAccepted(result);
      } catch (err) {
        error = err;
      }
      return { result, error, requests };
    };
    const json =
      (body: unknown, status = 200) =>
      async () =>
        new Response(JSON.stringify(body), { status });
    const without = (field: string) => {
      const answer: Record<string, unknown> = { ...binanceReadOnlyKey };
      delete answer[field];
      return answer;
    };

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should accept a read-only key, with one signed request and no other', async () => {
      // The markets are not loaded here, so a call that needs them would be seen
      const { result, requests } = await check(json(binanceReadOnlyKey));

      expect(result).toEqual({ status: 'accepted' });
      expect(requests).toEqual([
        {
          method: 'GET',
          path: '/sapi/v1/account/apiRestrictions',
          signed: true,
        },
      ]);
    });

    it('should log every permission it reads, in order, for an accepted key', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check(json(binanceReadOnlyKey));

      expect(logSpy.mock.calls.map(([line]) => line)).toEqual([
        'Check 1 of 10: "Enable Reading (enableReading)" must be on: Binance says true, passed',
        'Check 2 of 10: "Enable Withdrawals (enableWithdrawals)" must be off: Binance says false, passed',
        'Check 3 of 10: "Enable Internal Transfer (enableInternalTransfer)" must be off: Binance says false, passed',
        'Check 4 of 10: "Permits Universal Transfer (permitsUniversalTransfer)" must be off: Binance says false, passed',
        'Check 5 of 10: "Enable Spot & Margin Trading (enableSpotAndMarginTrading)" must be off: Binance says false, passed',
        'Check 6 of 10: "Enable Margin Loan, Repay & Transfer (enableMargin)" must be off: Binance says false, passed',
        'Check 7 of 10: "Enable Futures (enableFutures)" must be off: Binance says false, passed',
        'Check 8 of 10: "Enable European Options (enableVanillaOptions)" must be off: Binance says false, passed',
        'Check 9 of 10: "Enable Portfolio Margin Trading (enablePortfolioMarginTrading)" must be off: Binance says false, passed',
        'Check 10 of 10: "Enable FIX API Trading (enableFixApiTrade)" must be off: Binance says false, passed',
      ]);
    });

    it('should log why each refused permission failed, and never an odd value itself', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check(
        json({
          ...without('enableFutures'),
          enableSpotAndMarginTrading: true,
          enableWithdrawals: 'secret text',
        }),
      );

      const logged = logSpy.mock.calls.map(([line]) => line);
      expect(logged).toContain(
        'Check 2 of 10: "Enable Withdrawals (enableWithdrawals)" must be off: Binance gives neither true nor false, failed',
      );
      expect(logged).toContain(
        'Check 5 of 10: "Enable Spot & Margin Trading (enableSpotAndMarginTrading)" must be off: Binance says true, failed',
      );
      expect(logged).toContain(
        'Check 7 of 10: "Enable Futures (enableFutures)" must be off: Binance does not give it, failed',
      );
      expect(logged.join('\n')).not.toContain('secret text');
    });

    it('should log no permission when the call fails', async () => {
      const logSpy = jest.spyOn(Logger.prototype, 'log').mockReturnValue();

      await check(json({ code: -2015, msg: 'Invalid API-key' }, 401));

      expect(logSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['enableFixReadOnly on', { enableFixReadOnly: true }],
      ['enableFixReadOnly off', { enableFixReadOnly: false }],
      ['enableFixReadOnly missing', { enableFixReadOnly: undefined }],
      ['an IP restriction', { ipRestrict: true }],
    ])('should accept a read-only key with %s', async (_name, fields) => {
      const { result } = await check(
        json({ ...binanceReadOnlyKey, ...fields }),
      );

      expect(result).toEqual({ status: 'accepted' });
    });

    describe.each(mustBeOff)('%s', (field) => {
      // Only the boolean false is "off"
      it.each([
        ['on', { ...binanceReadOnlyKey, [field]: true }],
        ['missing', without(field)],
        ['null', { ...binanceReadOnlyKey, [field]: null }],
        ['the text "false"', { ...binanceReadOnlyKey, [field]: 'false' }],
        ['the number 0', { ...binanceReadOnlyKey, [field]: 0 }],
      ])('should refuse the key and name it when %s', async (_name, body) => {
        const { result, error, requests } = await check(json(body));

        expect(result).toEqual({
          status: 'tooBroad',
          permissions: [expect.stringContaining(`(${field})`)],
        });
        expect(error.getStatus()).toBe(403);
        expect(error.message).toContain(`(${field})`);
        expect(requests).toHaveLength(1);
      });
    });

    it.each([
      ['enableSpotAndMarginTrading', 'Enable Spot & Margin Trading'],
      ['enableWithdrawals', 'Enable Withdrawals'],
    ])('should name %s in plain words', async (field, name) => {
      const { error } = await check(
        json({ ...binanceReadOnlyKey, [field]: true }),
      );

      expect(error.message).toContain(`turned off: "${name} (${field})".`);
    });

    it('should name every permission to turn off, not only the first', async () => {
      const allOn = Object.fromEntries(mustBeOff.map((field) => [field, true]));
      const { error } = await check(json({ ...binanceReadOnlyKey, ...allOn }));

      expect(error.getStatus()).toBe(403);
      expect(error.message.match(/\(\w+\)/g).sort()).toEqual(
        mustBeOff.map((field) => `(${field})`).sort(),
      );
    });

    it.each([
      ['off', { ...binanceReadOnlyKey, enableReading: false }],
      ['missing', without('enableReading')],
      ['the text "true"', { ...binanceReadOnlyKey, enableReading: 'true' }],
    ])('should ask to turn reading on when it is %s', async (_name, body) => {
      const { result, error } = await check(json(body));

      expect(result).toEqual({
        status: 'cannotReadTrades',
        permission: 'Enable Reading (enableReading)',
      });
      expect(error.getStatus()).toBe(403);
    });

    it('should name what to turn off first when reading is off as well', async () => {
      const { result } = await check(
        json({
          ...binanceReadOnlyKey,
          enableReading: false,
          enableWithdrawals: true,
        }),
      );

      expect(result).toEqual({
        status: 'tooBroad',
        permissions: ['Enable Withdrawals (enableWithdrawals)'],
      });
    });

    it.each([
      // Also what Binance answers when the request comes from an IP that is not allowed
      [-2015, 'Invalid API-key, IP, or permissions for action.'],
      [-2014, 'API-key format invalid.'],
      [-2008, 'Invalid Api-Key ID.'],
      [-1022, 'Signature for this request is not valid.'],
      [-1002, 'You are not authorized to execute this request.'],
    ])(
      'should answer 403 without the text of Binance on error %i',
      async (code, msg) => {
        const { result, error, requests } = await check(
          json({ code, msg }, 400),
        );

        expect(result).toEqual({ status: 'wrongKey' });
        expect(error.getStatus()).toBe(403);
        expect(error.message).not.toContain(msg);
        expect(requests).toHaveLength(1);
      },
    );

    it('should answer 403 when the secret cannot sign a request', async () => {
      const { error, requests } = await check(
        json(binanceReadOnlyKey),
        '-----BEGIN PRIVATE KEY-----',
      );

      expect(error.getStatus()).toBe(403);
      expect(requests).toEqual([]);
    });

    it.each([
      [
        'a network error',
        () =>
          Promise.reject(
            Object.assign(new Error('secret text'), { code: 'ECONNRESET' }),
          ),
      ],
      ['a rate limit', json({ code: -1003, msg: 'Too many requests' }, 429)],
      [
        'a rate limit that is not JSON',
        async () => new Response('<p>secret text</p>', { status: 429 }),
      ],
      ['a clock that is off', json({ code: -1021, msg: 'Timestamp' }, 400)],
      // ccxt gives these the class OperationFailed, not NetworkError
      ['an unknown error', json({ code: -1000, msg: 'Unknown error' }, 400)],
      ['disconnected', json({ code: -1001, msg: 'Internal error' }, 400)],
      ['a bus error', json({ code: -1006, msg: 'Unexpected response' }, 400)],
      ['a busy server', json({ code: -1008, msg: 'Overloaded' }, 400)],
      // Binance can answer this with HTTP 200
      ['maintenance', json({ code: 1, msg: 'System is under maintenance.' })],
      ['a system status', json({ status: 1, msg: 'system_maintenance' })],
      ['an empty object', json({})],
      ['a list', json([binanceReadOnlyKey])],
      ['JSON that is not an object', json(true)],
      [
        'an object without a permission',
        json({ ipRestrict: false, createTime: 1698645219000 }),
      ],
    ])('should answer 502 on %s', async (_name, answer) => {
      const { result, error, requests } = await check(answer);

      expect(result).toEqual({ status: 'unreachable' });
      expect(error.getStatus()).toBe(502);
      expect(requests).toHaveLength(1);
    });
  });
});
