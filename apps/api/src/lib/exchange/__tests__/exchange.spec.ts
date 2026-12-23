import { faker } from '@faker-js/faker';
import { HttpException, Logger } from '@nestjs/common';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import {
  AccountNotEnabled,
  AuthenticationError,
  Dictionary,
  ExchangeError,
  ExchangeNotAvailable,
  InvalidOrder,
  MarketInterface,
  NetworkError,
  PermissionDenied,
  RequestTimeout,
} from 'ccxt';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { BitstampExchange } from 'src/lib/exchange/bitstamp-exchange';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import { KrakenExchange } from 'src/lib/exchange/kraken-exchange';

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

    type CheckCall =
      | 'privatePostClosedOrders'
      | 'privatePostBalance'
      | 'privatePostCancelOrder'
      | 'privatePostLedgers'
      | 'privatePostWithdrawStatus';

    const mustFail: [CheckCall, string[]][] = [
      ['privatePostBalance', ['Query Funds']],
      [
        'privatePostCancelOrder',
        ['Create & modify orders', 'Cancel & close orders'],
      ],
      ['privatePostLedgers', ['Query ledger entries']],
      ['privatePostWithdrawStatus', ['Withdraw']],
    ];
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
        privatePostBalance:
          stub('privatePostBalance').mockRejectedValue(denied()),
        privatePostCancelOrder: stub(
          'privatePostCancelOrder',
        ).mockRejectedValue(denied()),
        privatePostLedgers:
          stub('privatePostLedgers').mockRejectedValue(denied()),
        privatePostWithdrawStatus: stub(
          'privatePostWithdrawStatus',
        ).mockRejectedValue(denied()),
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
      for (const [call] of mustFail) {
        expect(spies[call]).not.toHaveBeenCalled();
      }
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

    it('should ask for closed orders in a window before Kraken existed', async () => {
      await krakenExchange.validateCredentials();

      const [{ start, end }] = spies.privatePostClosedOrders.mock.calls[0];
      expect(start).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(start);
      // Kraken opened in 2013
      expect(end).toBeLessThan(Date.UTC(2011, 0, 1) / 1000);
    });

    it('should try to cancel only an id that cannot be an order or a user reference', async () => {
      await krakenExchange.validateCredentials();

      expect(spies.privatePostCancelOrder.mock.calls).toEqual([
        [{ txid: 'NOSUCH-ORDER-EXISTS' }],
      ]);
      const [{ txid }] = spies.privatePostCancelOrder.mock.calls[0];
      // The shape of a Kraken order id, with no digit in it
      expect(txid).toMatch(/^[A-Z]{6}-[A-Z]{5}-[A-Z]{6}$/);
    });

    describe.each(mustFail)('when %s is not denied', (call, permissions) => {
      const expectRefused = async () => {
        await expect(krakenExchange.validateCredentials()).resolves.toEqual({
          status: 'tooBroad',
          permissions,
        });
        // The calls after it are made all the same
        for (const [otherCall] of mustFail) {
          expect(spies[otherCall]).toHaveBeenCalledTimes(1);
        }
      };

      it('should refuse the key on success', async () => {
        spies[call].mockResolvedValue({ error: [], result: {} });
        await expectRefused();
      });

      it.each([
        new InvalidOrder('kraken {"error":["EOrder:Unknown order"]}'),
        new ExchangeError('kraken {"error":["EGeneral:Unknown"]}'),
        new AuthenticationError('kraken {"error":["EAPI:Invalid key"]}'),
        // Extends PermissionDenied, but is not "permission denied"
        new AccountNotEnabled('kraken'),
        new Error('PermissionDenied'),
      ])('should refuse the key on %p', async (error) => {
        spies[call].mockRejectedValue(error);
        await expectRefused();
      });

      it('should not accept the key on a timeout, nor call the permission on', async () => {
        spies[call].mockRejectedValue(new RequestTimeout('kraken timed out'));

        await expect(krakenExchange.validateCredentials()).resolves.toEqual({
          status: 'unreachable',
        });
      });
    });

    it('should name every permission to turn off, not only the first', async () => {
      for (const [call] of mustFail) {
        spies[call].mockResolvedValue({ error: [], result: {} });
      }

      await expect(krakenExchange.validateCredentials()).resolves.toEqual({
        status: 'tooBroad',
        permissions: [
          'Query Funds',
          'Create & modify orders',
          'Cancel & close orders',
          'Query ledger entries',
          'Withdraw',
        ],
      });
    });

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
      Balance: permissionDenied,
      CancelOrder: permissionDenied,
      Ledgers: permissionDenied,
      WithdrawStatus: permissionDenied,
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
              JSON.stringify(
                error
                  ? { error: [error] }
                  : { error: [], result: { closed: {}, count: 0 } },
              ),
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

    it('should accept a key that can only read trades, with these five calls', async () => {
      await expect(check(readOnlyKey)).resolves.toEqual({
        result: { status: 'accepted' },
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
    ])('should stop at closed orders on "%s"', async (error, result) => {
      await expect(
        check({ ...readOnlyKey, ClosedOrders: error }),
      ).resolves.toEqual({ result, endpoints: ['ClosedOrders'] });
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

    it('should let an outage win over a permission already found on', async () => {
      const { result } = await check({
        ...readOnlyKey,
        Balance: undefined,
        CancelOrder: 'EService:Unavailable',
      });

      expect(result).toEqual({ status: 'unreachable' });
    });

    it('should refuse a key that may cancel, on "unknown order"', async () => {
      const { result } = await check({
        ...readOnlyKey,
        CancelOrder: 'EOrder:Unknown order',
      });

      expect(result).toEqual({
        status: 'tooBroad',
        permissions: ['Create & modify orders', 'Cancel & close orders'],
      });
    });
  });

  describe('BitstampExchange', () => {
    let bitstampExchange: BitstampExchange;

    beforeAll(() => {
      const exchangeData: GetExchangeDto = {
        userId: 1,
        accessKeyId: 1,
        exchange: ExchangeNameEnum.BITSTAMP,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      };
      bitstampExchange = new BitstampExchange(exchangeData);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should refuse the key if the credentials are invalid', async () => {
      // Stub the underlying ccxt call so no network request is made: the
      // exchange refuses the credentials with an authentication error.
      const tokenSpy = jest
        .spyOn(bitstampExchange.exchange, 'privatePostWebsocketsToken')
        .mockRejectedValue(
          new AuthenticationError(
            'bitstamp {"status":"error","code":"API0001"}',
          ),
        );

      await expect(bitstampExchange.validateCredentials()).resolves.toEqual({
        status: 'wrongKey',
      });
      expect(tokenSpy).toHaveBeenCalledTimes(1);
    });
  });

  // Its own check comes later: until then, the balance is the only call that must fail
  describe.each([
    [
      ExchangeNameEnum.BITSTAMP,
      'privatePostWebsocketsToken',
      { token: 'token', valid_sec: 60 },
    ],
  ])('%s key check', (exchange, firstCall, firstAnswer) => {
    let client;

    beforeEach(() => {
      client = ExchangeFactory.create({
        userId: 1,
        accessKeyId: 1,
        exchange,
        key: faker.string.alphanumeric({ length: 24 }),
        secret: faker.string.alphanumeric({ length: 24 }),
      });
      // A call that is not stubbed ends here, not at the exchange
      jest
        .spyOn(client.exchange, 'fetch')
        .mockRejectedValue(new Error('A test tried to reach the exchange'));
      jest
        .spyOn(client.exchange, firstCall as any)
        .mockResolvedValue(firstAnswer);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('should accept a key that is denied the balance', async () => {
      jest
        .spyOn(client.exchange, 'fetchBalance')
        .mockRejectedValue(new PermissionDenied('denied'));

      await expect(client.validateCredentials()).resolves.toEqual({
        status: 'accepted',
      });
    });

    it('should not accept a key if the first answer is not the expected one', async () => {
      client.exchange[firstCall].mockResolvedValue({});
      const balanceSpy = jest
        .spyOn(client.exchange, 'fetchBalance')
        .mockRejectedValue(new PermissionDenied('denied'));

      await expect(client.validateCredentials()).resolves.toEqual({
        status: 'unreachable',
      });
      expect(balanceSpy).not.toHaveBeenCalled();
    });

    it('should refuse a key that can read the balance', async () => {
      jest.spyOn(client.exchange, 'fetchBalance').mockResolvedValue({});

      await expect(client.validateCredentials()).resolves.toEqual({
        status: 'tooBroad',
        permissions: [],
      });
    });

    it.each([
      new NetworkError('ccxt text'),
      new RequestTimeout('ccxt text'),
      new ExchangeNotAvailable('ccxt text'),
    ])(
      'should say, in either call, that the exchange could not be reached on %p',
      async (error) => {
        const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
        const balanceSpy = jest
          .spyOn(client.exchange, 'fetchBalance')
          .mockRejectedValue(error);

        await expect(client.validateCredentials()).resolves.toEqual({
          status: 'unreachable',
        });
        expect(balanceSpy).toHaveBeenCalledTimes(1);

        client.exchange[firstCall].mockRejectedValue(error);
        await expect(client.validateCredentials()).resolves.toEqual({
          status: 'unreachable',
        });
        expect(balanceSpy).toHaveBeenCalledTimes(1);

        expect(warnSpy).toHaveBeenCalledTimes(2);
        const logged = JSON.stringify(warnSpy.mock.calls);
        expect(logged).toContain(error.constructor.name);
        expect(logged).not.toContain('ccxt text');
      },
    );

    it.each([new PermissionDenied('denied'), new ExchangeError('other')])(
      'should refuse the key if the first call fails with %p',
      async (error) => {
        client.exchange[firstCall].mockRejectedValue(error);

        await expect(client.validateCredentials()).resolves.toEqual({
          status: 'wrongKey',
        });
      },
    );

    it('should throw on any other error of the balance call', async () => {
      jest
        .spyOn(client.exchange, 'fetchBalance')
        .mockRejectedValue(new ExchangeError('other'));

      await expect(client.validateCredentials()).rejects.toThrow('other');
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

    const krakenDenied = json({ error: ['EGeneral:Permission denied'] });
    // By exchange: a key that is accepted
    const accepted: Record<string, Record<string, Answer>> = {
      [ExchangeNameEnum.KRAKEN]: {
        ClosedOrders: json({ error: [], result: { closed: {}, count: 0 } }),
        Balance: krakenDenied,
        CancelOrder: krakenDenied,
        Ledgers: krakenDenied,
        WithdrawStatus: krakenDenied,
      },
      [ExchangeNameEnum.BITSTAMP]: {
        websockets_token: json({ token: 'token', valid_sec: 60 }),
        account_balances: json({ error: 'No permission found' }),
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
        // The balance call of Bitstamp would load them first
        markets: {},
        markets_by_id: {},
        fetchImplementation: (url: string, { headers }) => {
          // ccxt cannot handle a connection that drops during a compressed body
          expect(headers['Accept-Encoding']).toBe('identity');
          const endpoint = new URL(url).pathname
            .split('/')
            .filter(Boolean)
            .pop();
          requested.push(endpoint);
          return answers[endpoint]();
        },
      });
      const before = [client.exchange.fetch, client.exchange.onRestResponse];
      const result = await client.validateCredentials();
      // The order sync must not get the behaviour of the key check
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

        expect(result).toEqual({ status: 'accepted' });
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

    it('should not call a Kraken permission on when the JSON is not from the API', async () => {
      const { result } = await check(ExchangeNameEnum.KRAKEN, {
        ...accepted[ExchangeNameEnum.KRAKEN],
        Balance: json({ message: 'proxy' }),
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
      ['a clock that is off', json({ code: -1021, msg: 'Timestamp' }, 400)],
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
