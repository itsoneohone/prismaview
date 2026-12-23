import { faker } from '@faker-js/faker';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import {
  AccountNotEnabled,
  AuthenticationError,
  Dictionary,
  ExchangeError,
  InvalidOrder,
  MarketInterface,
  PermissionDenied,
  RequestTimeout,
} from 'ccxt';
import { BitstampExchange } from 'src/lib/exchange/bitstamp-exchange';
import { GetExchangeDto } from 'src/lib/exchange/dto';
import { ExchangeFactory } from 'src/lib/exchange/exchange.factory';
import { KrakenExchange } from 'src/lib/exchange/kraken-exchange';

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
                error ? { error: [error] } : { error: [], result: {} },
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

  // Their own checks come later: until then, the balance is the only call that must fail
  describe.each([
    [ExchangeNameEnum.BITSTAMP, 'privatePostWebsocketsToken'],
    [ExchangeNameEnum.BINANCE, 'fetchStatus'],
  ])('%s key check', (exchange, firstCall) => {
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
      jest.spyOn(client.exchange, firstCall as any).mockResolvedValue({});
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

    it('should refuse a key that can read the balance', async () => {
      jest.spyOn(client.exchange, 'fetchBalance').mockResolvedValue({});

      await expect(client.validateCredentials()).resolves.toEqual({
        status: 'tooBroad',
        permissions: [],
      });
    });

    it('should throw on any other error of the balance call', async () => {
      jest
        .spyOn(client.exchange, 'fetchBalance')
        .mockRejectedValue(new ExchangeError('other'));

      await expect(client.validateCredentials()).rejects.toThrow('other');
    });
  });
});
