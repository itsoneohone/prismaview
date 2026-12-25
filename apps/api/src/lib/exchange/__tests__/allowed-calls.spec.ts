import { ArgumentsHost, HttpException, Logger } from '@nestjs/common';
import { BaseError } from 'ccxt';
import { assertKeyAccepted } from '@access-key/key-check-answer';
import { ExchangeNameEnum, SyncPartEnum } from '@/generated/prisma/client';
import {
  BINANCE_CALLS,
  BITSTAMP_CALLS,
  KRAKEN_CALLS,
} from '@lib/exchange/allowed-calls';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { CallNotAllowedError } from '@lib/exchange/shared/guarded-client';
import {
  runKeyCheck,
  tryCall,
  withStrictAnswers,
} from '@lib/exchange/shared/key-check';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { KRAKEN_CALL_COSTS } from '@lib/exchange/shared/kraken-pacer';
import {
  krakenKeyInfo,
  krakenLedgerRow,
  krakenTrade,
  readOrders,
} from '@lib/exchange/stubs';
import { PriceService } from '@price/price.service';
import { GlobalExceptionFilter } from '@shared/filters/global-exception.filter';

const { KRAKEN, BINANCE, BITSTAMP } = ExchangeNameEnum;
const exchanges = [KRAKEN, BINANCE, BITSTAMP];

const API_KEY = 'theapikeyoftheuser000000';
const API_SECRET = 'thesecretoftheuser000000';

const bitstampDenied = {
  status: 'error',
  reason: 'No permission found',
  code: 'API0003',
};
const minute = 1700000000;

// What the faked exchanges answer, by method, host and path. The key can only read trades
const answers: Record<string, unknown> = {
  'GET api.kraken.com/0/public/Assets': {
    error: [],
    result: {
      XXBT: { aclass: 'currency', altname: 'XBT', decimals: 10 },
      ZUSD: { aclass: 'currency', altname: 'USD', decimals: 4 },
    },
  },
  'GET api.kraken.com/0/public/AssetPairs': {
    error: [],
    result: {
      XXBTZUSD: {
        altname: 'XBTUSD',
        wsname: 'XBT/USD',
        base: 'XXBT',
        quote: 'ZUSD',
        pair_decimals: 1,
        lot_decimals: 8,
        ordermin: '0.0001',
        status: 'online',
      },
    },
  },
  'GET api.kraken.com/0/public/OHLC': {
    error: [],
    result: {
      XXBTZUSD: [[minute, '1', '2', '0.5', '1.5', '1.2', '10', 5]],
      last: minute,
    },
  },
  'POST api.kraken.com/0/private/ClosedOrders': {
    error: [],
    result: {
      closed: {
        'OAAAAA-BBBBB-CCCCCC': {
          status: 'closed',
          opentm: minute,
          vol: '1',
          vol_exec: '1',
          cost: '100',
          fee: '0.1',
          price: '100',
          descr: {
            pair: 'XBTUSD',
            type: 'buy',
            ordertype: 'limit',
            price: '100',
          },
        },
      },
      count: 1,
    },
  },
  'POST api.kraken.com/0/private/TradesHistory': {
    error: [],
    result: { trades: { 'TAAAAA-BBBBB-CCCCCC': krakenTrade('O-1', minute) } },
  },
  'POST api.kraken.com/0/private/QueryTrades': {
    error: [],
    result: { 'TAAAAA-BBBBB-CCCCCC': krakenTrade('O-1', minute) },
  },
  'POST api.kraken.com/0/private/Ledgers': {
    error: [],
    result: { ledger: { 'LAAAAA-BBBBB-CCCCCC': krakenLedgerRow(minute) } },
  },
  'POST api.kraken.com/0/private/GetApiKeyInfo': krakenKeyInfo([
    'query-closed-trades',
    'query-ledger',
  ]),

  'GET api.binance.com/api/v3/exchangeInfo': {
    symbols: [
      {
        symbol: 'BTCUSDT',
        status: 'TRADING',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        isSpotTradingAllowed: true,
        permissions: ['SPOT'],
        orderTypes: ['LIMIT', 'MARKET'],
        filters: [],
      },
    ],
  },
  'GET fapi.binance.com/fapi/v1/exchangeInfo': {
    symbols: [
      {
        symbol: 'BTCUSDT',
        status: 'TRADING',
        contractType: 'PERPETUAL',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        marginAsset: 'USDT',
        pricePrecision: 2,
        quantityPrecision: 3,
        orderTypes: ['LIMIT', 'MARKET'],
        filters: [],
      },
    ],
  },
  'GET dapi.binance.com/dapi/v1/exchangeInfo': {
    symbols: [
      {
        symbol: 'BTCUSD_PERP',
        contractStatus: 'TRADING',
        contractType: 'PERPETUAL',
        contractSize: 100,
        baseAsset: 'BTC',
        quoteAsset: 'USD',
        marginAsset: 'BTC',
        pricePrecision: 1,
        quantityPrecision: 0,
        orderTypes: ['LIMIT', 'MARKET'],
        filters: [],
      },
    ],
  },
  'GET api.binance.com/api/v3/klines': [
    [minute * 1000, '1', '2', '0.5', '1.5', '10'],
  ],
  'GET fapi.binance.com/fapi/v1/klines': [
    [minute * 1000, '1', '2', '0.5', '1.5', '10'],
  ],
  // Here the volume in the base currency is the eighth value
  'GET dapi.binance.com/dapi/v1/klines': [
    [minute * 1000, '1', '2', '0.5', '1.5', '99', minute * 1000 + 59999, '10'],
  ],
  'GET api.binance.com/sapi/v1/account/apiRestrictions': {
    enableReading: true,
    enableWithdrawals: false,
    enableInternalTransfer: false,
    enableMargin: false,
    enableFutures: false,
    permitsUniversalTransfer: false,
    enableVanillaOptions: false,
    enableFixApiTrade: false,
    enableSpotAndMarginTrading: false,
    enablePortfolioMarginTrading: false,
  },

  'GET www.bitstamp.net/api/v2/markets/': [
    {
      name: 'BTC/USD',
      market_symbol: 'btcusd',
      base_currency: 'BTC',
      base_decimals: 8,
      counter_currency: 'USD',
      counter_decimals: 0,
      minimum_order_value: '10',
      trading: 'Enabled',
      description: 'Bitcoin / U.S. dollar',
      market_type: 'SPOT',
    },
  ],
  'GET www.bitstamp.net/api/v2/ohlc/btcusd/': {
    data: {
      pair: 'BTC/USD',
      ohlc: [
        {
          timestamp: String(minute),
          open: '1',
          high: '2',
          low: '0.5',
          close: '1.5',
          volume: '10',
        },
      ],
    },
  },
  'POST www.bitstamp.net/api/v2/user_transactions/': [],
  ...Object.fromEntries(
    [
      'account_balances',
      'open_orders/all',
      'withdrawal-requests',
      'cancel_order',
      'buy/btcusd',
      'buy/market/btcusd',
      'buy/instant/btcusd',
      'sell/btcusd',
      'sell/market/btcusd',
      'sell/instant/btcusd',
      'btc_withdrawal',
      'transfer-to-main',
      'transfer-from-main',
    ].map((path) => [`POST www.bitstamp.net/api/v2/${path}/`, bitstampDenied]),
  ),
};

const requestsTo = (host: string) =>
  Object.keys(answers).filter((request) => request.includes(host));

describe('Allowed calls', () => {
  // Every request that reached the transport
  let sent: string[];
  // Those that no answer above is for. Something may catch the error, so it is kept
  let unexpected: string[];

  // Only the request function is faked: everything above it is ccxt's and ours
  const fakeTransport = <T extends { exchange: any }>(
    client: T,
    enableRateLimit = false,
  ): T => {
    Object.assign(client.exchange, {
      enableRateLimit,
      fetchImplementation: async (url: string, { method }) => {
        const { host, pathname } = new URL(url);
        const request = `${method} ${host}${pathname}`;
        sent.push(request);
        if (!(request in answers)) {
          unexpected.push(request);
          throw new Error(`A test tried to reach the exchange: ${request}`);
        }
        return new Response(JSON.stringify(answers[request]));
      },
    });
    return client;
  };

  const createClient = (exchange: ExchangeNameEnum, key = API_KEY) =>
    fakeTransport(
      ExchangeFactory.create({
        userId: 1,
        accessKeyId: 1,
        exchange,
        key,
        secret: key && API_SECRET,
      }),
    );

  // The raw client. It is typed loosely, as a caller of any ccxt method would see it
  const createRawClient = (exchange: ExchangeNameEnum, key?: string): any =>
    createClient(exchange, key).exchange;

  const errorOf = async (call: () => unknown): Promise<any> => {
    try {
      await call();
    } catch (error) {
      return error;
    }
    throw new Error('The call did not fail');
  };

  const expectRefused = async (call: () => unknown) => {
    sent = [];
    const error = await errorOf(call);
    expect(error).toBeInstanceOf(CallNotAllowedError);
    expect(error).not.toBeInstanceOf(BaseError);
    expect(error).not.toBeInstanceOf(HttpException);
    expect(sent).toEqual([]);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain(API_SECRET);
    return error;
  };

  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    sent = [];
    unexpected = [];
    jest.spyOn(Logger.prototype, 'log').mockReturnValue();
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    expect(unexpected).toEqual([]);
  });

  // Spelled out on purpose. A change here is a change of what the app may do with a user's
  // key: it must never place or cancel a real order, or move funds
  describe('the lists', () => {
    it('should allow Kraken these requests only', () => {
      expect(KRAKEN_CALLS).toEqual([
        { method: 'GET', api: 'public', path: 'Assets' },
        { method: 'GET', api: 'public', path: 'AssetPairs' },
        { method: 'GET', api: 'public', path: 'OHLC' },
        { method: 'POST', api: 'private', path: 'ClosedOrders' },
        { method: 'POST', api: 'private', path: 'TradesHistory' },
        { method: 'POST', api: 'private', path: 'QueryTrades' },
        { method: 'POST', api: 'private', path: 'Ledgers' },
        { method: 'POST', api: 'private', path: 'GetApiKeyInfo' },
      ]);
    });

    it('should allow Binance these requests only', () => {
      expect(BINANCE_CALLS).toEqual([
        { method: 'GET', api: 'public', path: 'exchangeInfo' },
        { method: 'GET', api: 'fapiPublic', path: 'exchangeInfo' },
        { method: 'GET', api: 'dapiPublic', path: 'exchangeInfo' },
        { method: 'GET', api: 'public', path: 'klines' },
        { method: 'GET', api: 'fapiPublic', path: 'klines' },
        { method: 'GET', api: 'dapiPublic', path: 'klines' },
        { method: 'GET', api: 'sapi', path: 'account/apiRestrictions' },
      ]);
    });

    it('should allow Bitstamp these requests only', () => {
      const order = { pair: 'btcusd', amount: '0' };
      const transfer = { amount: '0', currency: 'BTC', subAccount: '0' };
      const post = (path: string, params?: Record<string, string>) => ({
        method: 'POST',
        api: 'private',
        path,
        ...(params && { params }),
      });
      expect(BITSTAMP_CALLS).toEqual([
        { method: 'GET', api: 'public', path: 'markets/' },
        { method: 'GET', api: 'public', path: 'ohlc/{pair}/' },
        post('user_transactions/'),
        post('account_balances/'),
        post('open_orders/all/'),
        post('withdrawal-requests/'),
        post('cancel_order/', { id: '0' }),
        post('buy/{pair}/', order),
        post('buy/market/{pair}/', order),
        post('buy/instant/{pair}/', order),
        post('sell/{pair}/', order),
        post('sell/market/{pair}/', order),
        post('sell/instant/{pair}/', order),
        post('btc_withdrawal/', {
          amount: '0',
          address: '1111111111111111111114oLvT2',
        }),
        post('transfer-to-main/', transfer),
        post('transfer-from-main/', transfer),
      ]);
    });
  });

  // `loadMarkets` and `fetchOHLCV` are ccxt's own here, not stubs: a request that is missing
  // from a list would break the real price fetch
  describe('what the app does', () => {
    const binanceMarkets = [
      'GET api.binance.com/api/v3/exchangeInfo',
      'GET fapi.binance.com/fapi/v1/exchangeInfo',
      'GET dapi.binance.com/dapi/v1/exchangeInfo',
    ];
    const prices: [ExchangeNameEnum, string, string[]][] = [
      [
        KRAKEN,
        'BTC/USD',
        [
          'GET api.kraken.com/0/public/Assets',
          'GET api.kraken.com/0/public/AssetPairs',
          'GET api.kraken.com/0/public/OHLC',
        ],
      ],
      [
        BINANCE,
        'BTC/USDT',
        [...binanceMarkets, 'GET api.binance.com/api/v3/klines'],
      ],
      // Futures: USDT-margined, then coin-margined
      [
        BINANCE,
        'BTC/USDT:USDT',
        [...binanceMarkets, 'GET fapi.binance.com/fapi/v1/klines'],
      ],
      [
        BINANCE,
        'BTC/USD:BTC',
        [...binanceMarkets, 'GET dapi.binance.com/dapi/v1/klines'],
      ],
      [
        BITSTAMP,
        'BTC/USD',
        [
          'GET www.bitstamp.net/api/v2/markets/',
          'GET www.bitstamp.net/api/v2/ohlc/btcusd/',
        ],
      ],
    ];

    it.each(prices)(
      'should fetch the prices of %s %s as before',
      async (exchange, market, requests) => {
        const service = new PriceService(undefined);
        for (const client of service['_getCryptoExchanges']()) {
          fakeTransport(client);
        }

        const candles = await service.fetchOhlcv(exchange, market, {
          startDateString: new Date(minute * 1000).toISOString(),
          limit: 10,
        });

        expect(candles).toEqual([
          [minute * 1000, 1, 2, 0.5, 1.5, 10, '2023-11-14T22:13:20.000Z'],
        ]);
        // Some of them are made at the same time, in any order
        expect(sent.sort()).toEqual(requests.sort());
      },
    );

    it.each(exchanges)('should complete the key check of %s', async (name) => {
      await expect(createClient(name).validateCredentials()).resolves.toEqual({
        status: 'accepted',
      });
    });

    const readTradesAndLedger = async (client: KrakenExchange) => {
      const read: string[][] = [];
      await client.withSyncSession(async (session) => {
        const period = { start: 0, end: Date.now() };
        for (const pages of [
          session.readPages(SyncPartEnum.TRADES, period),
          session.readTradesById(['TAAAAA-BBBBB-CCCCCC']),
          session.readPages(SyncPartEnum.LEDGER, period),
        ]) {
          for await (const rows of pages) {
            read.push(rows.map(({ id }) => id));
          }
        }
      });
      return read;
    };

    it('should fetch the trades of Kraken, of a period and by id, and the ledger', async () => {
      await expect(
        readTradesAndLedger(createClient(KRAKEN) as KrakenExchange),
      ).resolves.toEqual([
        ['TAAAAA-BBBBB-CCCCCC'],
        ['TAAAAA-BBBBB-CCCCCC'],
        ['LAAAAA-BBBBB-CCCCCC'],
      ]);
      expect(sent).toEqual([
        'GET api.kraken.com/0/public/Assets',
        'GET api.kraken.com/0/public/AssetPairs',
        'POST api.kraken.com/0/private/TradesHistory',
        'POST api.kraken.com/0/private/QueryTrades',
        'POST api.kraken.com/0/private/Ledgers',
      ]);
    });

    it('should fetch the closed orders of Kraken', async () => {
      const client = createClient(KRAKEN) as KrakenExchange;

      const orders = await readOrders(client, [new Date(0), new Date()]);

      expect(orders.map(({ value }) => value)).toEqual([
        expect.objectContaining({
          id: 'OAAAAA-BBBBB-CCCCCC',
          symbol: 'BTC/USD',
        }),
      ]);
      expect(sent).toEqual([
        'GET api.kraken.com/0/public/Assets',
        'GET api.kraken.com/0/public/AssetPairs',
        'POST api.kraken.com/0/private/ClosedOrders',
      ]);
    });

    it.each([
      [KRAKEN, 'kraken.com', KRAKEN_CALLS],
      [BINANCE, 'binance.com', BINANCE_CALLS],
      [BITSTAMP, 'bitstamp.net', BITSTAMP_CALLS],
    ] as const)(
      'should make every request on the list of %s, so that none is there for nothing',
      async (name, host, calls) => {
        const service = new PriceService(undefined);
        fakeTransport(service['_getCryptoExchange'](name));
        for (const [exchange, market] of prices) {
          if (exchange === name) {
            await service.fetchOhlcv(name, market);
          }
        }
        await createClient(name).validateCredentials();
        if (name === KRAKEN) {
          await readTradesAndLedger(createClient(name) as KrakenExchange);
        }

        expect([...new Set(sent)].sort()).toEqual(requestsTo(host).sort());
        expect(new Set(sent).size).toBe(calls.length);
      },
    );

    it.each(exchanges)('should leave the data of ccxt readable', (name) => {
      const exchange = createRawClient(name);

      expect(exchange.id).toBe(name.toLowerCase());
      expect(exchange.has.fetchOHLCV).toBe(true);
      expect(exchange.timeframes['1m']).toBeDefined();
      expect(exchange.exceptions.exact).toBeDefined();
      expect(exchange.isDictionary({})).toBe(true);
      expect(exchange.apiKey).toBe(API_KEY);
    });
  });

  describe('a call that is not on the list', () => {
    // By exchange: a market, and one raw call in each form that ccxt has for it
    const orders = {
      [KRAKEN]: {
        market: 'BTC/USD',
        raw: 'privatePostAddOrder',
        snake: 'private_post_add_order',
        request: ['AddOrder', ['private'], 'POST'],
      },
      [BINANCE]: {
        market: 'BTC/USDT',
        raw: 'privatePostOrder',
        snake: 'private_post_order',
        request: ['order', ['private'], 'POST'],
      },
      // On the list, but only with amount 0
      [BITSTAMP]: {
        market: 'BTC/USD',
        raw: 'privatePostBuyPair',
        snake: 'private_post_buy_pair',
        request: ['buy/{pair}/', ['private'], 'POST'],
      },
    };
    const params = { pair: 'btcusd', amount: '12345.678', price: '1' };

    describe.each(exchanges)('of %s', (name) => {
      const { market, raw, snake, request } = orders[name];
      const [path, api, method] = request as [string, string[], string];

      it.each(['createOrder', 'create_order'])(
        'should be refused in %s',
        async (unified) => {
          // Markets without a key, as ccxt's Binance asks for more with one
          const markets = await createRawClient(name, null).loadMarkets();
          const exchange = createRawClient(name);
          exchange.setMarkets(markets);

          const error = await expectRefused(() =>
            exchange[unified](market, 'limit', 'buy', 12345.678, 1),
          );

          expect(error.message).toContain(`${method} private ${path}`);
          expect(error.message).not.toContain('12345');
        },
      );

      it.each([raw, snake])('should be refused in %s', async (rawMethod) => {
        const exchange = createRawClient(name);

        const error = await expectRefused(() => exchange[rawMethod](params));

        expect(error.message).toContain(`${method} private ${path}`);
        expect(error.message).not.toContain('12345');
      });

      it.each(['request', 'fetch2'])(
        'should be refused in the generic %s',
        async (generic) => {
          const exchange = createRawClient(name);

          await expectRefused(() =>
            exchange[generic](path, api, method, params),
          );
        },
      );

      it('should be refused when signed by hand and given to fetch', async () => {
        const exchange = createRawClient(name);
        const signed = exchange.sign(path, api, method, params);

        const error = await expectRefused(() =>
          exchange.fetch(
            signed.url,
            signed.method,
            signed.headers,
            signed.body,
          ),
        );

        expect(error.message).not.toContain('12345');
        expect(error.message).not.toContain('signature');
      });

      it('should be refused before the rate limit and the signing, also without a key', async () => {
        const exchange = createRawClient(name, null);
        exchange.enableRateLimit = true;
        const throttle = jest.spyOn(exchange, 'throttle');
        const sign = jest.spyOn(exchange, 'sign');

        // By itself, ccxt throws an AuthenticationError here
        await expectRefused(() => exchange[raw](params));

        expect(throttle).not.toHaveBeenCalled();
        expect(sign).not.toHaveBeenCalled();
      });

      it('should be refused with another HTTP method or API', async () => {
        const exchange = createRawClient(name);
        const [{ path: allowed }] = {
          [KRAKEN]: KRAKEN_CALLS,
          [BINANCE]: BINANCE_CALLS,
          [BITSTAMP]: BITSTAMP_CALLS,
        }[name];

        await expectRefused(() => exchange.request(allowed, ['public'], 'PUT'));
        await expectRefused(() =>
          exchange.request(allowed, ['private'], 'GET'),
        );
      });
    });

    // ccxt sends these to other endpoints than an order on a spot market
    it.each([
      ['BTC/USDT:USDT', 'fapiPrivate'],
      ['BTC/USD:BTC', 'dapiPrivate'],
    ])(
      'should be refused in createOrder on the Binance futures market %s',
      async (market, api) => {
        const markets = await createRawClient(BINANCE, null).loadMarkets();
        const exchange = createRawClient(BINANCE);
        exchange.setMarkets(markets);

        const error = await expectRefused(() =>
          exchange.createOrder(market, 'limit', 'buy', 12345, 1),
        );

        expect(error.message).toContain(`POST ${api} order`);
        expect(error.message).not.toContain('12345');
      },
    );

    it('should not name the parameters in a path written by hand', async () => {
      const error = await expectRefused(() =>
        createRawClient(BINANCE).request(
          `order?key=${API_KEY}`,
          ['private'],
          'POST',
        ),
      );

      expect(error.message).toContain('POST private order');
    });

    it('should be refused on a keyed Binance client that loads the markets', async () => {
      const client = createClient(BINANCE);

      const error = await expectRefused(() => client.loadMarkets());

      expect(error.message).toContain('GET sapi capital/config/getall');
    });
  });

  describe('a call with fixed parameters', () => {
    const pinned = [
      ...KRAKEN_CALLS.map((call) => [KRAKEN, call] as const),
      ...BITSTAMP_CALLS.map((call) => [BITSTAMP, call] as const),
    ]
      .filter(([, { params }]) => params)
      .map(([name, call]) => [name, call.path, call] as const);

    it('should be each one that can cancel, order or move funds', () => {
      expect(pinned.map(([, path]) => path)).toEqual([
        'cancel_order/',
        'buy/{pair}/',
        'buy/market/{pair}/',
        'buy/instant/{pair}/',
        'sell/{pair}/',
        'sell/market/{pair}/',
        'sell/instant/{pair}/',
        'btc_withdrawal/',
        'transfer-to-main/',
        'transfer-from-main/',
      ]);
    });

    it.each(pinned)(
      'should be refused with any other parameter: %s %s',
      async (name, path, { api, method, params }) => {
        const exchange = createRawClient(name);
        const call = (other: unknown) =>
          exchange.request(path, [api], method, other);

        await expectRefused(() => call(undefined));
        await expectRefused(() => call({}));
        await expectRefused(() => call({ ...params, price: '1' }));
        for (const key of Object.keys(params)) {
          const missing: Record<string, unknown> = { ...params };
          delete missing[key];
          await expectRefused(() => call(missing));
          await expectRefused(() => call({ ...params, [key]: '1' }));
          await expectRefused(() => call({ ...params, [key]: undefined }));
          await expectRefused(() => call({ ...params, [key]: [params[key]] }));
          await expectRefused(() => call({ ...missing, other: params[key] }));
        }
        // Equal, but not strictly
        if (params.amount) {
          await expectRefused(() => call({ ...params, amount: 0 }));
        }

        // The very same parameters do go out
        await call(params).catch(() => undefined);
        expect(sent).toHaveLength(1);
      },
    );

    it('should be sent as it was checked, whatever happens to the parameters later', async () => {
      const exchange = createRawClient(BITSTAMP);
      const bodies: string[] = [];
      const { fetchImplementation } = exchange;
      exchange.fetchImplementation = (url: string, options) => {
        bodies.push(options.body);
        return fetchImplementation(url, options);
      };
      exchange.enableRateLimit = true;
      const params = { pair: 'btcusd', amount: '0' };

      // The rate limit makes ccxt wait between the check and the signing
      const call = errorOf(() => exchange.privatePostBuyPair(params));
      params.amount = '5';
      await call;

      expect(bodies).toEqual(['amount=0']);
    });
  });

  // The second gate knows an approved call by its async context
  describe('the gate in fetch', () => {
    it('should let approved calls through that wait for the rate limit together', async () => {
      const exchange = createRawClient(KRAKEN);
      Object.assign(exchange, { enableRateLimit: true });
      exchange.throttler.config.refillRate = 1 / 20;
      const throttle = jest.spyOn(exchange, 'throttle');

      await Promise.all([
        exchange.publicGetAssets(),
        exchange.publicGetAssetPairs(),
        exchange.privatePostClosedOrders(),
      ]);

      expect(throttle).toHaveBeenCalledTimes(3);
      expect(sent).toHaveLength(3);
    });

    it('should refuse a call by hand while and after an approved one is made', async () => {
      const exchange = createRawClient(KRAKEN);
      const url = 'https://api.kraken.com/0/private/AddOrder';

      const approved = exchange.publicGetAssets();
      const during = errorOf(() => exchange.fetch(url, 'POST'));
      await approved;
      const after = errorOf(() => exchange.fetch(url, 'POST'));

      expect(await during).toBeInstanceOf(CallNotAllowedError);
      expect(await after).toBeInstanceOf(CallNotAllowedError);
      expect(sent).toEqual(['GET api.kraken.com/0/public/Assets']);
    });

    it('should not let the approved call of one client open another', async () => {
      const exchange = createRawClient(KRAKEN);
      const other = createRawClient(BITSTAMP);
      const url = 'https://www.bitstamp.net/api/v2/buy/btcusd/';
      let error: unknown;
      const { fetchImplementation } = exchange;
      exchange.fetchImplementation = async (...args) => {
        error = await errorOf(() => other.fetch(url, 'POST'));
        return fetchImplementation(...args);
      };

      await exchange.publicGetAssets();

      expect(error).toBeInstanceOf(CallNotAllowedError);
      expect(sent).toEqual(['GET api.kraken.com/0/public/Assets']);
    });

    it.each(exchanges)(
      'should guard the %s client during a key check and after it',
      async (name) => {
        const client = createClient(name);
        const exchange: any = client.exchange;
        const byHand = () =>
          exchange.fetch('https://example.com/order?signature=x', 'POST');

        // Not as a network error, which would answer 502
        await expectRefused(() => withStrictAnswers(exchange, byHand));

        await client.validateCredentials();
        await expectRefused(byHand);
        await expectRefused(() => exchange.request('x', ['private'], 'POST'));
      },
    );
  });

  // A refused call is a mistake in the app: it must end as a logged 500, and never as an
  // answer about the key or the exchange
  describe('a refused call', () => {
    const notAllowed = new CallNotAllowedError('x', 'POST private y', 'z');
    const refuse = () => Promise.reject(notAllowed);

    it('should not be classified by a key check', async () => {
      await expect(tryCall(refuse)).rejects.toBe(notAllowed);
      await expect(
        runKeyCheck({
          liveness: { call: refuse, permission: 'R' },
          mustFail: [],
        }),
      ).rejects.toBe(notAllowed);
      await expect(
        runKeyCheck({
          liveness: { call: async () => ({}), permission: 'R' },
          mustFail: [{ call: refuse, permissions: ['A'] }],
        }),
      ).rejects.toBe(notAllowed);
    });

    // The key check of each class, changed by mistake to make another call
    it.each([
      [KRAKEN, 'privatePostClosedOrders', 'privatePostAddOrder'],
      [KRAKEN, 'privatePostGetApiKeyInfo', 'privatePostWithdraw'],
      [BITSTAMP, 'privatePostUserTransactions', 'privatePostCancelAllOrders'],
      [BITSTAMP, 'privatePostBuyPair', 'privatePostEthWithdrawal'],
      [BINANCE, 'sapiGetAccountApiRestrictions', 'privatePostOrder'],
    ])(
      'should end the key check of %s as a logged 500, when %s became %s',
      async (name, call, mistake) => {
        const client = createClient(name);
        const exchange: any = client.exchange;
        jest
          .spyOn(exchange, call)
          .mockImplementation(() => exchange[mistake]({ amount: '12345' }));

        const error = await errorOf(async () =>
          assertKeyAccepted(await client.validateCredentials()),
        );
        expect(error).toBeInstanceOf(CallNotAllowedError);

        const json = jest.fn();
        const status = jest.fn(() => ({ json }));
        new GlobalExceptionFilter().catch(error, {
          switchToHttp: () => ({ getResponse: () => ({ status }) }),
        } as unknown as ArgumentsHost);

        expect(status).toHaveBeenCalledWith(500);
        expect(json).toHaveBeenCalledWith({
          statusCode: 500,
          message: 'Internal server error',
        });
        const logged = JSON.stringify(errorSpy.mock.calls);
        expect(logged).toContain('CallNotAllowedError');
        expect(logged).not.toContain('12345');
      },
    );

    it.each(exchanges)(
      'should not be hidden by loadMarkets of %s',
      async (name) => {
        const client = createClient(name, null);
        const exchange: any = client.exchange;
        jest
          .spyOn(exchange, 'fetchMarkets')
          .mockImplementation(() => exchange.request('x', ['public'], 'GET'));

        await expect(client.loadMarkets()).rejects.toBeInstanceOf(
          CallNotAllowedError,
        );
      },
    );

    it('should fail the order sync, with no orders', async () => {
      const client = createClient(KRAKEN) as KrakenExchange;
      const exchange: any = client.exchange;
      jest
        .spyOn(exchange, 'privatePostClosedOrders')
        .mockImplementation(() => exchange.privatePostOpenOrders());

      const error = await errorOf(() =>
        readOrders(client, [new Date(0), new Date()]),
      );

      expect(error).not.toBeInstanceOf(HttpException);
      expect(error).toBeInstanceOf(CallNotAllowedError);
      expect(JSON.stringify(errorSpy.mock.calls)).toContain(
        'CallNotAllowedError',
      );
      // Only the markets were loaded: the refused call was not sent
      expect(sent).toEqual([
        'GET api.kraken.com/0/public/Assets',
        'GET api.kraken.com/0/public/AssetPairs',
      ]);
    });
  });
});

describe('Kraken call costs', () => {
  it('should give a cost for every private Kraken call that the app may make, and no other', () => {
    const privateCalls = KRAKEN_CALLS.filter(
      ({ api }) => api === 'private',
    ).map(({ path }) => path);

    expect(Object.keys(KRAKEN_CALL_COSTS).sort()).toEqual(
      [...new Set(privateCalls)].sort(),
    );
  });
});
