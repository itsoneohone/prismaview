import { Logger } from '@nestjs/common';
import {
  AuthenticationError,
  DDoSProtection,
  ExchangeError,
  ExchangeNotAvailable,
  kraken,
  InvalidNonce,
  NetworkError,
  PermissionDenied,
  RateLimitExceeded,
} from 'ccxt';
import { ExchangeNameEnum, SyncPartEnum } from '@/generated/prisma/client';
import { SyncRow, SyncSession } from '@lib/exchange/exchange.base';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import {
  droppedAnswer,
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenLedgerAccount,
  krakenLedgerRow,
  krakenMarketAnswers,
  krakenOrder,
  krakenOrdersPage,
  krakenTrade,
  krakenTradesAccount,
  readOrders as readOrdersOf,
} from '@lib/exchange/stubs';
import { sleep } from '@/shared/utils/time';

// Waiting through the shared helper moves the fake clock, so that no test really waits. Any
// other timer stays pending, and `sync` below fails on it
jest.mock('@/shared/utils/time', () => {
  const actual = jest.requireActual('@/shared/utils/time');
  return {
    ...actual,
    sleep: jest.fn((ms: number) => {
      const slept = actual.sleep(ms);
      jest.advanceTimersByTime(ms);
      return slept;
    }),
  };
});

const SECRET_TEXT = 'secret text';
const start = new Date('2023-11-01T00:00:00.000Z');
const end = new Date('2023-12-01T00:00:00.000Z');

const firstPageParams = {
  trades: 'true',
  // One second before `start`, as Kraken leaves out the start itself
  start: '1698796799',
  // One second after `end`, for an order closed within its last millisecond
  end: '1701388801',
  closetime: 'close',
  with_cursor: 'true',
};

const refuse = (error: string) =>
  jsonAnswer({ error: [error], text: SECRET_TEXT });

// Two pages, most recent first, as Kraken sends them
const pageOne = krakenOrdersPage(
  { 'O-4': 1700000400, 'O-3': 1700000300 },
  { cursor: { next: 'cursor-2' } },
);
const pageTwo = krakenOrdersPage({ 'O-2': 1700000200, 'O-1': 1700000100 });

describe('KrakenExchange.withSyncSession', () => {
  let logSpies: jest.SpyInstance[];

  beforeEach(() => {
    // Only what the waiting uses: the answers are read with the others
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    jest.mocked(sleep).mockClear();
    logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (level) => jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const createClient = () =>
    new KrakenExchange({
      userId: 1,
      accessKeyId: 1,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'theapikeyoftheuser000000',
      secret: 'thesecretoftheuser000000',
    });

  const readOrders = (
    client: KrakenExchange,
    period: [Date, Date] = [start, end],
    onPage?: (rows: SyncRow[]) => unknown,
  ) => readOrdersOf(client, period, onPage);

  // Sync with these answers to `ClosedOrders`, one for each request or one for all of them, or
  // to other endpoints.
  // `prepare` can change the client first
  const sync = async (
    answers: FakeAnswer | FakeAnswer[],
    others: Record<string, FakeAnswer> = {},
    prepare: (exchange: kraken) => void = () => {},
    period: [Date, Date] = [start, end],
  ) => {
    const client = createClient();
    const { exchange } = client;
    const requests = fakeNetwork(exchange, {
      ...krakenMarketAnswers,
      ClosedOrders: answers,
      ...others,
    });
    // On, as in production, so that a sync that leaves it on is seen to use it
    exchange.enableRateLimit = true;
    const throttle = jest
      .spyOn(exchange, 'throttle')
      .mockResolvedValue(undefined);
    prepare(exchange);
    const clientState = () => [
      exchange.fetch,
      exchange.onRestResponse,
      exchange.enableRateLimit,
    ];
    const before = clientState();
    const startedAt = performance.now();

    // All of them, if the sync did not fail
    let orders: any[];
    let error: any;
    const pages: SyncRow[][] = [];
    try {
      const rows = await readOrders(client, period, (page) => pages.push(page));
      orders = rows.map(({ value }) => value);
    } catch (err) {
      error = err;
    }

    // Whatever happens, these hold for every sync
    expect(clientState()).toEqual(before);
    // ccxt's wait would come on top of ours
    expect(throttle).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
    for (const { headers } of requests) {
      expect(headers['Accept-Encoding']).toBe('identity');
    }
    const logged = logSpies.flatMap((spy) => spy.mock.calls.flat());
    for (const entry of logged) {
      expect(typeof entry).toBe('string');
      // Kraken's error code may be named (see `describeError`); its other text never
      expect(entry).not.toMatch(/secret text|"error"|cursor-/);
    }
    const pageRequests = requests.filter((r) => r.endpoint === 'ClosedOrders');
    return {
      orders,
      error,
      // What was given, also before a failure
      pages,
      // In milliseconds since the start of the sync
      sentAt: pageRequests.map(({ sentAt }) => sentAt - startedAt),
      duration: performance.now() - startedAt,
      logged: logged.join('\n'),
      endpoints: requests.map(({ endpoint }) => endpoint),
      pageParams: pageRequests.map(({ params }) => params),
    };
  };
  const ids = (orders: { id: string }[]) => orders.map(({ id }) => id);

  describe('pages', () => {
    it('should load the markets, then read the pages in order by cursor', async () => {
      const pageThree = krakenOrdersPage({ 'O-0': 1700000000 });
      const { orders, endpoints, pageParams } = await sync([
        jsonAnswer(pageOne),
        jsonAnswer({
          ...pageTwo,
          result: { ...pageTwo.result, cursor: { next: 'cursor-3' } },
        }),
        jsonAnswer(pageThree),
      ]);

      // Each page is sorted by ccxt, oldest first; the pages stay as they were fetched
      expect(ids(orders)).toEqual(['O-3', 'O-4', 'O-1', 'O-2', 'O-0']);
      expect(endpoints).toEqual([
        'Assets',
        'AssetPairs',
        'ClosedOrders',
        'ClosedOrders',
        'ClosedOrders',
      ]);
      // In full: no `ofs`, and the same window each time
      expect(pageParams).toEqual([
        firstPageParams,
        { ...firstPageParams, cursor: 'cursor-2' },
        { ...firstPageParams, cursor: 'cursor-3' },
      ]);
    });

    it('should log each page with the close times of its orders', async () => {
      const { logged } = await sync([jsonAnswer(pageOne), jsonAnswer(pageTwo)]);

      // The stub closes each order 60 s after it opens
      expect(logged).toContain(
        'Fetched page 1: 2 orders, dated 2023-11-14T22:19:20.000Z to 2023-11-14T22:21:00.000Z',
      );
      expect(logged).toContain(
        'Fetched page 2: 2 orders, dated 2023-11-14T22:16:00.000Z to 2023-11-14T22:17:40.000Z',
      );
    });

    it('should log an empty page without close times', async () => {
      const { logged } = await sync([jsonAnswer(krakenOrdersPage({}))]);

      expect(logged).toMatch(/^Fetched page 1: 0 orders$/m);
    });

    it.each([
      ['no cursor', {}],
      ['a null cursor', { cursor: null }],
      ['a cursor without next', { cursor: {} }],
      ['a null next', { cursor: { next: null } }],
      ['an empty next', { cursor: { next: '' } }],
    ])('should end at a page with %s', async (_name, rest) => {
      const { orders, pageParams } = await sync([
        // `count` says that there is more, which must not matter
        jsonAnswer(
          krakenOrdersPage({ 'O-1': 1700000000 }, { count: 500, ...rest }),
        ),
      ]);

      expect(ids(orders)).toEqual(['O-1']);
      expect(pageParams).toEqual([firstPageParams]);
    });

    it('should end at a full page of 50 without a cursor, and go on after a short one with it', async () => {
      const fifty = Object.fromEntries(
        Array.from({ length: 50 }, (_, i) => [`O-${i}`, 1700000000 + i]),
      );
      const { orders, pageParams } = await sync([
        jsonAnswer(krakenOrdersPage({}, { cursor: { next: 'cursor-2' } })),
        jsonAnswer(krakenOrdersPage(fifty)),
      ]);

      expect(orders).toHaveLength(50);
      expect(pageParams).toHaveLength(2);
    });

    it('should give no orders if Kraken has none', async () => {
      const { orders, error } = await sync([jsonAnswer(krakenOrdersPage({}))]);

      expect(error).toBeUndefined();
      expect(orders).toEqual([]);
    });

    it("should give the orders the shape of ccxt's fetchClosedOrders", async () => {
      const { orders } = await sync([jsonAnswer(pageTwo)]);
      const { exchange } = createClient();
      fakeNetwork(exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: jsonAnswer(pageTwo),
      });

      expect(orders).toEqual(await exchange.fetchClosedOrders());
      expect(orders[0]).toMatchObject({
        id: 'O-1',
        symbol: 'BTC/USD',
        status: 'closed',
        info: { id: 'O-1', ...krakenOrder(1700000100) },
      });
    });

    it.each([
      [
        'a stop-loss-limit order whose limit price is in percent',
        { ordertype: 'stop-loss-limit', price: '90.0', price2: '-1.0000%' },
      ],
      ['a limit order whose price starts with #', { price: '#5.0' }],
    ])(
      'should give %s, which ccxt cannot parse, as unreadable, with its id and reason',
      async (_name, descr) => {
        const order = krakenOrder(1700000250);
        const { orders, error, logged, pageParams } = await sync([
          jsonAnswer({
            ...pageOne,
            result: {
              ...pageOne.result,
              closed: {
                'O-4': krakenOrder(1700000400),
                'O-ODD': { ...order, descr: { ...order.descr, ...descr } },
                'O-3': krakenOrder(1700000300),
              },
            },
          }),
          jsonAnswer(pageTwo),
        ]);

        expect(error).toBeUndefined();
        // The others keep the order of their page, oldest first; the unreadable one follows them
        expect(ids(orders)).toEqual(['O-3', 'O-4', 'O-ODD', 'O-1', 'O-2']);
        expect(orders[2]).toEqual({
          id: 'O-ODD',
          unreadable: 'ccxt cannot parse it (SyntaxError)',
        });
        expect(pageParams).toHaveLength(2);
        // OrderService logs it, with the other orders it does not save
        expect(logged).not.toMatch(/O-ODD|#5|%/);
      },
    );

    it('should ask for a page only when the one before it has been dealt with', async () => {
      const client = createClient();
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: [jsonAnswer(pageOne), jsonAnswer(pageTwo)],
      });
      const seen: number[] = [];

      await readOrders(client, undefined, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        seen.push(requests.length);
      });

      // After the 2 market calls
      expect(seen).toEqual([3, 4]);
    });

    it('should put the client back, and ask for nothing more, if a page cannot be dealt with', async () => {
      const client = createClient();
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: [jsonAnswer(pageOne), jsonAnswer(pageTwo)],
      });
      const { exchange } = client;
      exchange.enableRateLimit = true;
      jest.spyOn(exchange, 'throttle').mockResolvedValue(undefined);
      const { fetch } = exchange;
      const failure = new Error('cannot be saved');

      await expect(
        readOrders(client, undefined, () => Promise.reject(failure)),
      ).rejects.toBe(failure);

      expect(requests).toHaveLength(3);
      expect(exchange.enableRateLimit).toBe(true);
      expect(exchange.fetch).toBe(fetch);
      // It is no failure of the exchange
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it('should give the pages before the one that fails', async () => {
      const { pages, error } = await sync([
        jsonAnswer(pageOne),
        refuse('EService:Timeout'),
      ]);

      expect(error).toBeInstanceOf(ExchangeNotAvailable);
      expect(pages.map(ids)).toEqual([['O-3', 'O-4']]);
    });
  });

  describe('trades', () => {
    const period = { start: start.getTime(), end: end.getTime() };
    const readTrades = async (
      answers: Record<string, FakeAnswer | FakeAnswer[]>,
      pagesOf: (session: SyncSession) => AsyncIterable<SyncRow[]> = (session) =>
        session.readPages(SyncPartEnum.TRADES, period),
    ) => {
      const client = createClient();
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ...answers,
      });
      const pages: SyncRow<any>[][] = [];
      await client.withSyncSession(async (session) => {
        for await (const page of pagesOf(session)) {
          pages.push(page as SyncRow<any>[]);
        }
      });
      return {
        pages,
        calls: requests
          .filter(({ method }) => method === 'POST')
          .map(({ endpoint, params }) => [endpoint, params]),
      };
    };

    it('should be read newest first by cursor, in the same window on every page', async () => {
      const { pages, calls } = await readTrades(
        krakenTradesAccount(
          {
            'T-OLD': krakenTrade('O-1', start.getTime() / 1000 - 0.5),
            'T-1': krakenTrade('O-1', 1700000100.703),
            'T-2': krakenTrade('O-1', 1700000200),
            'T-3': krakenTrade('O-1', 1700000300),
          },
          2,
        ),
      );

      expect(pages.map(ids)).toEqual([['T-3', 'T-2'], ['T-1']]);
      expect(pages[1][0].time).toBe(1700000100703);
      const window = {
        start: firstPageParams.start,
        end: firstPageParams.end,
        with_cursor: 'true',
      };
      // In full: no offset, and not the deprecated `ledgers`
      expect(calls).toEqual([
        ['TradesHistory', window],
        ['TradesHistory', { ...window, cursor: 'after-2' }],
      ]);
    });

    it('should be asked for by id, at most 20 in one call, with a row for each', async () => {
      const wanted = Array.from({ length: 41 }, (_, i) => `T-${i}`);
      const account = Object.fromEntries(
        wanted
          .filter((id) => id !== 'T-7')
          .map((id) => [id, krakenTrade('O-1', 1700000000)]),
      );

      const { pages, calls } = await readTrades(
        krakenTradesAccount(account),
        ({ readTradesById }) => readTradesById(wanted),
      );

      expect(calls).toEqual(
        [wanted.slice(0, 20), wanted.slice(20, 40), wanted.slice(40)].map(
          (batch) => ['QueryTrades', { txid: batch.join(',') }],
        ),
      );
      expect(pages.flatMap(ids)).toEqual(wanted);
      expect(pages[0][7].value).toEqual({
        unreadable: 'the exchange did not return it',
      });
      expect(pages[0][8].value).toMatchObject({ symbol: 'BTC/USD' });
    });

    it('should not be asked for if there is no id', async () => {
      const { calls } = await readTrades({}, ({ readTradesById }) =>
        readTradesById([]),
      );

      expect(calls).toEqual([]);
    });

    it('should share the retries of a sync with the orders', async () => {
      const limited = refuse('EAPI:Rate limit exceeded');
      const none = jsonAnswer({ error: [], result: { trades: {} } });

      await expect(
        readTrades(
          {
            ClosedOrders: [limited, limited, jsonAnswer(krakenOrdersPage({}))],
            TradesHistory: [limited, limited, none],
            QueryTrades: limited,
          },
          async function* (session) {
            yield* session.readPages(SyncPartEnum.ORDERS, period);
            yield* session.readPages(SyncPartEnum.TRADES, period);
            yield* session.readTradesById(['T-1']);
          },
        ),
      ).rejects.toBeInstanceOf(DDoSProtection);
      // Four calls were repeated, and not the fifth that was refused
      expect(Logger.prototype.warn).toHaveBeenCalledTimes(4);
    });

    it.each([
      ['no list of trades', { result: {} }],
      ['an unusable cursor', { result: { trades: {}, cursor: { next: 5 } } }],
    ])('should fail on an answer with %s', async (_name, answer) => {
      await expect(
        readTrades({ TradesHistory: jsonAnswer({ error: [], ...answer }) }),
      ).rejects.toBeInstanceOf(ExchangeNotAvailable);
    });

    it.each<[string, object, string[]]>([
      ['a common order', {}, ['T-1', 'T-2']],
      ['an order without trades', { trades: undefined }, []],
      ['a margin order', { descr: { leverage: '5:1' } }, []],
      [
        'an order that settles a position',
        { descr: { leverage: 'none', ordertype: 'settle-position' } },
        [],
      ],
    ])('should give the trade ids of %s', async (_name, changes, expected) => {
      let given: string[];
      await createSession(async ({ tradeIdsOf }) => {
        given = tradeIdsOf({
          info: { ...krakenOrder(), trades: ['T-1', 'T-2'], ...changes },
        });
      });

      expect(given).toEqual(expected);
    });

    const createSession = (sync: (session: SyncSession) => Promise<void>) => {
      const client = createClient();
      fakeNetwork(client.exchange, krakenMarketAnswers);
      return client.withSyncSession(sync);
    };
  });

  describe('the ledger', () => {
    const period = { start: start.getTime(), end: end.getTime() };
    const readLedger = async (answers: FakeAnswer | FakeAnswer[]) => {
      const client = createClient();
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        Ledgers: answers,
      });
      const pages: SyncRow<any>[][] = [];
      let error: unknown;
      await client
        .withSyncSession(async ({ readPages }) => {
          for await (const page of readPages(SyncPartEnum.LEDGER, period)) {
            pages.push(page);
          }
        })
        .catch((err: unknown) => (error = err));
      return {
        pages,
        error,
        calls: requests
          .filter(({ method }) => method === 'POST')
          .map(({ endpoint, params }) => [endpoint, params]),
      };
    };
    const window = {
      start: firstPageParams.start,
      end: firstPageParams.end,
      with_cursor: 'true',
    };

    it('should be read newest first by cursor, in the same window on every page', async () => {
      const { pages, calls } = await readLedger(
        krakenLedgerAccount(
          {
            'L-OLD': krakenLedgerRow(start.getTime() / 1000 - 0.5),
            'L-1': krakenLedgerRow(1700000100.703),
            'L-2': krakenLedgerRow(1700000200),
            'L-3': krakenLedgerRow(1700000300),
          },
          2,
        ),
      );

      expect(pages.map(ids)).toEqual([['L-3', 'L-2'], ['L-1']]);
      expect(pages[1][0].time).toBe(1700000100703);
      // In full: no offset, and no filter on the type
      expect(calls).toEqual([
        ['Ledgers', window],
        ['Ledgers', { ...window, cursor: 'after-2' }],
      ]);
      expect(Logger.prototype.log).toHaveBeenCalledWith(
        expect.stringMatching(/^Fetched page 1: 2 ledger rows, dated /),
      );
    });

    it('should be paced, and asked for again after a refusal for the rate limit', async () => {
      const { pages, calls, error } = await readLedger([
        refuse('EAPI:Rate limit exceeded'),
        krakenLedgerAccount({ 'L-1': krakenLedgerRow(1700000100) }),
      ]);

      expect(error).toBeUndefined();
      expect(pages.map(ids)).toEqual([['L-1']]);
      expect(calls).toHaveLength(2);
      expect(sleep).toHaveBeenCalledTimes(1);
    });

    it('should keep a row that has no date, as unreadable, at the end of the period', async () => {
      const { pages } = await readLedger(
        jsonAnswer({
          error: [],
          result: { ledger: { 'L-1': { type: 'trade' }, 'L-2': null } },
        }),
      );

      expect(pages).toEqual([
        [
          {
            id: 'L-1',
            time: period.end,
            value: { unreadable: 'it has no date' },
          },
          {
            id: 'L-2',
            time: period.end,
            value: { unreadable: 'it is not a ledger row' },
          },
        ],
      ]);
    });

    it('should be empty if Kraken says so', async () => {
      const { pages, error } = await readLedger(krakenLedgerAccount({}));

      expect(error).toBeUndefined();
      expect(pages).toEqual([[]]);
    });

    it.each([
      ['no ledger', { result: { count: 0 } }],
      ['a null ledger', { result: { ledger: null } }],
      ['no result', {}],
      ['an unusable cursor', { result: { ledger: {}, cursor: { next: 5 } } }],
    ])(
      'should fail on an answer with %s, and give no page for it',
      async (_name, answer) => {
        const { pages, error } = await readLedger(
          jsonAnswer({ error: [], ...answer }),
        );

        expect(error).toBeInstanceOf(ExchangeNotAvailable);
        expect(pages).toEqual([]);
      },
    );
  });

  describe('the time of an order', () => {
    const at = (closetm: unknown, descr = {}) => {
      const order = krakenOrder(1700000000);
      return { ...order, closetm, descr: { ...order.descr, ...descr } };
    };
    const closed = (orders: Record<string, object>, cursor?: string) =>
      jsonAnswer({
        error: [],
        result: { closed: orders, cursor: { next: cursor } },
      });

    it('should be when it was closed, to the millisecond below, also if ccxt cannot parse the order', async () => {
      const { pages } = await sync([
        closed({
          A: at(1700000300.703),
          B: at(1700000200.950905),
          UNREADABLE: at(1700000100.5, { price: '#5.0' }),
        }),
      ]);

      expect(
        Object.fromEntries(pages[0].map(({ id, time }) => [id, time])),
      ).toEqual({
        A: 1700000300703,
        B: 1700000200950,
        UNREADABLE: 1700000100500,
      });
      expect(pages[0].at(-1).value).toMatchObject({
        unreadable: expect.any(String),
      });
    });

    it.each([undefined, null, 0, 'x'])(
      'should be the end of the period if Kraken gives %p, so that the order is not lost',
      async (closetm) => {
        const { pages } = await sync([closed({ A: at(closetm) })]);

        expect(pages).toEqual([
          [expect.objectContaining({ id: 'A', time: end.getTime() })],
        ]);
      },
    );
  });

  describe('pairs that Kraken does not list', () => {
    // The symbol of an order on this pair, with made-up lists of assets and of quote currencies
    const symbolOf = async (
      pair: string,
      assets: string[] = [],
      quotes: string[] = [],
    ) => {
      const asset = (altname: string) => ({ altname, decimals: 8 });
      const Assets = jsonAnswer({
        error: [],
        result: {
          XXBT: asset('XBT'),
          XETH: asset('ETH'),
          ZUSD: asset('USD'),
          ...Object.fromEntries(assets.map((name) => [name, asset(name)])),
        },
      });
      const AssetPairs = jsonAnswer({
        error: [],
        result: {
          XXBTZUSD: { altname: 'XBTUSD', base: 'XXBT', quote: 'ZUSD' },
          XETHXXBT: { altname: 'ETHXBT', base: 'XETH', quote: 'XXBT' },
          XBTXETH: { altname: 'XBTETH', base: 'XXBT', quote: 'XETH' },
          ...Object.fromEntries(
            quotes.map((quote) => [
              `XBT${quote}`,
              { altname: `XBT${quote}`, base: 'XXBT', quote },
            ]),
          ),
        },
      });
      const order = krakenOrder();
      const { orders } = await sync(
        [
          jsonAnswer({
            error: [],
            result: {
              closed: { 'O-1': { ...order, descr: { ...order.descr, pair } } },
            },
          }),
        ],
        { Assets, AssetPairs },
      );
      expect(orders).toHaveLength(1);
      return { symbol: orders[0].symbol, fee: orders[0].fee };
    };

    it.each<[string, string, string[]?, string[]?]>([
      // Bases that Kraken's list does not have, but ccxt's own table does
      ['EOSEUR', 'EOS/EUR'],
      ['MATICEUR', 'MATIC/EUR'],
      ['OMGUSDT', 'OMG/USDT'],
      ['USDTJPY', 'USDT/JPY'],
      // ccxt's names for the currencies, as for a listed pair
      ['EOSXBT', 'EOS/BTC'],
      // The quote of a listed pair is known too
      ['EOSEURQ', 'EOS/EURQ', [], ['EURQ']],
      // Not split at an older id, such as ZAUD, XETH, XXBT or ZUSD
      ['XTZAUD', 'XTZ/AUD', ['XT']],
      ['SNXETH', 'SNX/ETH', ['SN']],
      ['AVAXXBT', 'AVAX/BTC', ['AVA', 'AVAX']],
      ['BLZUSD', 'BLZ/USD', ['BL', 'BLZ']],
      // TUSD would need a currency AN
      ['ANTUSD', 'ANT/USD', ['TUSD']],
    ])(
      'should split %s into %s',
      async (pair, symbol, assets = [], quotes = []) => {
        await expect(symbolOf(pair, assets, quotes)).resolves.toMatchObject({
          symbol,
          fee: { currency: symbol.split('/')[1] },
        });
      },
    );

    it.each<[string, string, string[]?, string[]?]>([
      ['has no known quote currency', 'EOSABC'],
      ['is only a quote currency', 'EUR'],
      ['is split already', 'EOS/EUR'],
      ['is not made of currencies', 'EOSEUR:BTNL'],
      // No listed pair is quoted in these
      ['can be quoted in PYUSD', 'EOSPYUSD'],
      ['can be quoted in RLUSD', 'EOSRLUSD'],
      ['can be quoted in TUSD', 'EOSTUSD'],
      ['can be quoted in PYUSD, a known asset', 'EOSPYUSD', ['PYUSD']],
      ['can be quoted in PYUSD, a listed quote', 'EOSPYUSD', [], ['PYUSD']],
      ['has a known base, but two quotes', 'SPYUSD', ['SPY', 'PYUSD']],
      ['has a known base with one of two quotes', 'SPYUSD', ['S', 'PYUSD']],
      ['has two known bases', 'SPYUSD', ['S', 'SPY', 'PYUSD'], ['PYUSD']],
      ['is two known currencies in two ways', 'SCTUSD', ['SC', 'SCT']],
      ['has an unknown base, before XBT', 'AVAXXBT', ['AVA']],
      ['has an unknown base, before USD', 'BLZUSD', ['BL']],
      ['has an unknown base, before ETH', 'QNXETH', ['QN']],
      ['has a known base and an unknown quote', 'EOSXYZ', ['XYZ']],
    ])(
      'should not guess at a pair that %s: %s',
      async (_name, pair, assets = [], quotes = []) => {
        // As ccxt gives it, which the mapper refuses
        expect((await symbolOf(pair, assets, quotes)).symbol).toBe(pair);
      },
    );

    it('should leave a listed pair to ccxt', async () => {
      const symbols = [
        await symbolOf('XBTPYUSD', [], ['PYUSD']),
        await symbolOf('XXBTZUSD'),
      ].map(({ symbol }) => symbol);
      expect(symbols).toEqual(['BTC/PYUSD', 'BTC/USD']);
    });
  });

  describe('period', () => {
    const iso = (from: string, to: string): [Date, Date] => [
      new Date(from),
      new Date(to),
    ];

    it.each([
      [
        'whole seconds',
        ['2024-01-01T00:00:00.000Z', '2024-02-01T00:00:00.000Z'],
        ['1704067199', '1706745601'],
      ],
      [
        'the first and last fraction of a second',
        ['2024-01-01T00:00:00.001Z', '2024-02-01T00:00:00.001Z'],
        ['1704067199', '1706745601'],
      ],
      [
        'the last fraction of a second',
        ['2024-01-01T00:00:00.999Z', '2024-02-01T00:00:00.999Z'],
        ['1704067199', '1706745601'],
      ],
      [
        'one moment',
        ['2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z'],
        ['1704067199', '1704067201'],
      ],
      [
        'the epoch',
        ['1970-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z'],
        ['0', '1704067201'],
      ],
      [
        'the first second after the epoch',
        ['1970-01-01T00:00:00.500Z', '2024-01-01T00:00:00.000Z'],
        ['0', '1704067201'],
      ],
      [
        'a time before the epoch',
        ['1960-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z'],
        ['0', '1704067201'],
      ],
    ])(
      'should send whole seconds that leave nothing out, the same for each page, for %s',
      async (_name, period, [sentStart, sentEnd]) => {
        const { pageParams } = await sync(
          [jsonAnswer(pageOne), jsonAnswer(pageTwo)],
          {},
          undefined,
          iso(period[0], period[1]),
        );

        const params = { ...firstPageParams, start: sentStart, end: sentEnd };
        expect(pageParams).toEqual([params, { ...params, cursor: 'cursor-2' }]);
      },
    );

    it('should drop the orders that the rounding adds, and keep those at both ends', async () => {
      const order = (closetm: number) => krakenOrder(1700000000, closetm);
      const { pages } = await sync(
        [
          jsonAnswer({
            error: [],
            result: {
              closed: {
                AFTER: order(1700000200.501),
                // Within the last millisecond
                'AT-END': order(1700000200.5007),
                'AT-START': order(1700000100.5),
                BEFORE: order(1700000100.4999),
              },
            },
          }),
        ],
        {},
        undefined,
        [new Date(1700000100500), new Date(1700000200500)],
      );

      expect(pages.map((page) => ids(page).sort())).toEqual([
        ['AT-END', 'AT-START'],
      ]);
    });

    // Kraken refuses such a period as invalid
    it.each([
      ['1970-01-01T00:00:00.000Z', '2010-01-01T00:00:00.000Z'],
      ['2010-01-01T00:00:00.000Z', '2010-01-01T00:00:01.000Z'],
      ['1970-01-01T00:00:00.000Z', '1970-01-01T00:00:00.000Z'],
    ])(
      'should ask for nothing from %s to %s, before Kraken existed',
      async (...period) => {
        const { orders, error, pageParams } = await sync(
          [],
          {},
          undefined,
          iso(period[0], period[1]),
        );

        expect(error).toBeUndefined();
        expect(orders).toEqual([]);
        expect(pageParams).toEqual([]);
      },
    );
  });

  describe('rate limit', () => {
    // Kraken's numbers for a Starter key, and the most that the key check can have used
    const MAXIMUM = 15;
    const DECAY = 0.33;
    const CALL = 2;
    const KEY_CHECK = 3;

    // Pages of one order each, all but the last with a cursor
    const manyPages = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        jsonAnswer(
          krakenOrdersPage(
            { [`O-${i + 1}`]: 1700000000 - i },
            i + 1 < count ? { cursor: { next: `cursor-${i + 2}` } } : {},
          ),
        ),
      );
    const taking =
      (ms: number, answer: FakeAnswer): FakeAnswer =>
      () => {
        jest.advanceTimersByTime(ms);
        return answer();
      };
    const http429 = jsonAnswer({ text: SECRET_TEXT }, 429);
    // As a proxy in front of Kraken might send it
    const notJson429 =
      (body: string): FakeAnswer =>
      async () =>
        new Response(body, { status: 429 });
    const limited = refuse('EAPI:Rate limit exceeded');

    // Kraken's side for a Starter key: it counts each call, and refuses one that does not fit
    const starterKey = (pages: FakeAnswer[], ms = 0) => {
      const seen = { refusedAt: [] as number[], highestAfterRefusal: 0 };
      const left = [...pages];
      let counter = KEY_CHECK;
      let last = performance.now();
      const answer: FakeAnswer = (params) => {
        const now = performance.now();
        counter = Math.max(0, counter - (DECAY * (now - last)) / 1000);
        last = now;
        const fits = counter + CALL <= MAXIMUM;
        if (fits) {
          counter += CALL;
        }
        jest.advanceTimersByTime(ms);
        if (!fits) {
          seen.refusedAt.push(performance.now());
          return limited(params);
        }
        if (seen.refusedAt.length > 0) {
          seen.highestAfterRefusal = Math.max(
            seen.highestAfterRefusal,
            counter,
          );
        }
        return left.shift()(params);
      };
      return { answer, seen };
    };

    it('should log each wait before it, with its length', async () => {
      const { logged } = await sync([limited, ...manyPages(10)]);

      const waits = logged.match(
        /^Waiting \d+\.\d s for Kraken's rate limit before the next page$/gm,
      );
      expect(waits).not.toBeNull();
      expect(waits).toHaveLength(jest.mocked(sleep).mock.calls.length);
    });

    it.each([0, 1000])(
      'should not wait at all if Kraken refuses nothing, if an answer takes %i ms',
      async (ms) => {
        const count = 80;
        const { orders, sentAt, duration } = await sync(
          manyPages(count).map((answer) => taking(ms, answer)),
        );

        expect(orders).toHaveLength(count);
        expect(sleep).not.toHaveBeenCalled();
        // Each page is asked for as soon as the one before is there
        expect(sentAt).toHaveLength(count);
        sentAt.forEach((at, i) => expect(at).toBeCloseTo(i * ms));
        expect(duration).toBeCloseTo(count * ms);
      },
    );

    it.each([0, 1000])(
      'should keep the counter of a Starter key under its maximum after one refusal, and wait no longer than that takes, if an answer takes %i ms',
      async (ms) => {
        const count = 40;
        const { answer, seen } = starterKey(manyPages(count), ms);
        const startedAt = performance.now();
        const { orders, sentAt, duration } = await sync(answer);

        expect(orders).toHaveLength(count);
        // Slowed down in time: Kraken refuses nothing more
        expect(seen.refusedAt).toHaveLength(1);
        expect(sentAt).toHaveLength(count + 1);
        expect(seen.highestAfterRefusal).toBeLessThan(MAXIMUM);

        const refusedAt = seen.refusedAt[0] - startedAt;
        const paced = sentAt.filter((at) => at >= refusedAt);
        expect(paced.length).toBeGreaterThan(30);
        // What has to decay from a full counter for the last call to end at 14, one below the
        // maximum. Each wait is rounded up to a millisecond
        const needed = ((MAXIMUM + CALL * paced.length - 14) / DECAY) * 1000;
        expect(sentAt.at(-1) - refusedAt).toBeLessThanOrEqual(
          needed + paced.length,
        );
        // Nothing but the answer follows the last call
        expect(duration - sentAt.at(-1)).toBeCloseTo(ms);
      },
    );

    it('should never wait for a sync of one page', async () => {
      const { orders, duration } = await sync(manyPages(1));

      expect(ids(orders)).toEqual(['O-1']);
      expect(sleep).not.toHaveBeenCalled();
      expect(duration).toBe(0);
    });

    it.each([
      ['an error in an HTTP 200 answer', limited],
      ['HTTP 429', http429],
      ['HTTP 429 with a web page', notJson429(`<p>${SECRET_TEXT}</p>`)],
      ['HTTP 429 with a plain text', notJson429(SECRET_TEXT)],
      ['HTTP 429 with no body', notJson429('')],
    ])(
      'should wait and ask for the same page again after %s',
      async (_name, refusal) => {
        const [first, second, third] = manyPages(3);
        const { orders, error, pageParams, sentAt } = await sync([
          first,
          refusal,
          second,
          third,
        ]);

        expect(error).toBeUndefined();
        expect(ids(orders)).toEqual(['O-1', 'O-2', 'O-3']);
        expect(pageParams).toEqual([
          firstPageParams,
          { ...firstPageParams, cursor: 'cursor-2' },
          { ...firstPageParams, cursor: 'cursor-2' },
          { ...firstPageParams, cursor: 'cursor-3' },
        ]);
        // From a full counter, down to where the call fits under 14
        const wait = ((MAXIMUM + CALL - 14) / DECAY) * 1000;
        expect(sentAt[2] - sentAt[1]).toBeGreaterThanOrEqual(wait);
        expect(sentAt[2] - sentAt[1]).toBeLessThan(wait + 2);
      },
    );

    it.each([
      ['RateLimitExceeded', http429, RateLimitExceeded],
      [
        'RateLimitExceeded for an answer that is not JSON',
        notJson429(`<p>${SECRET_TEXT}</p>`),
        RateLimitExceeded,
      ],
      ['DDoSProtection', limited, DDoSProtection],
    ])(
      'should give up after three attempts at a page, with %s',
      async (_name, refusal, errorClass) => {
        const { orders, error, pageParams } = await sync(
          Array<FakeAnswer>(10).fill(refusal),
        );

        expect(orders).toBeUndefined();
        expect(error.constructor).toBe(errorClass);
        expect(pageParams).toEqual(Array(3).fill(firstPageParams));
        // Not after the last attempt
        expect(sleep).toHaveBeenCalledTimes(2);
      },
    );

    it('should retry four times in one sync', async () => {
      const [first, second, third] = manyPages(3);
      const { orders, pageParams } = await sync([
        ...[limited, http429, first],
        ...[http429, limited, second],
        third,
      ]);

      expect(ids(orders)).toEqual(['O-1', 'O-2', 'O-3']);
      expect(pageParams).toHaveLength(7);
    });

    it('should give up at the fifth refusal in one sync', async () => {
      const { orders, error, pageParams } = await sync([
        ...manyPages(5).flatMap((page, i) => [
          i === 4 ? http429 : limited,
          page,
        ]),
      ]);

      expect(orders).toBeUndefined();
      // The last error, not an earlier one
      expect(error.constructor).toBe(RateLimitExceeded);
      expect(pageParams).toHaveLength(9);
    });

    it('should give each answered page once, and not a refused call or the markets', async () => {
      const client = createClient();
      const [first, second] = manyPages(2);
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: [limited, first, limited, limited, second],
      });
      const pagesAt: number[] = [];

      await readOrders(client, undefined, () => pagesAt.push(requests.length));

      // After the 2 market calls: the second and the fifth `ClosedOrders` call
      expect(pagesAt).toEqual([4, 7]);
    });

    it('should count the retries of all periods of a sync together', async () => {
      const client = createClient();
      const pages = manyPages(1);
      fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: [
          ...[limited, limited, pages[0]],
          ...[limited, limited, pages[0]],
          limited,
        ],
      });
      let periods = 0;

      await expect(
        client.withSyncSession(async ({ readPages }) => {
          const period = { start: start.getTime(), end: end.getTime() };
          for (; periods < 3; periods += 1) {
            for await (const page of readPages(SyncPartEnum.ORDERS, period)) {
              expect(page).toHaveLength(1);
            }
          }
        }),
      ).rejects.toBeInstanceOf(DDoSProtection);
      expect(periods).toBe(2);
    });

    it('should count the retries of each sync from zero', async () => {
      const client = createClient();
      const [first, second] = manyPages(2);
      const requests = fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ClosedOrders: [
          ...[limited, limited, limited],
          // Four, all that one sync may have: any retry carried over would be too many
          ...[limited, limited, first, limited, limited, second],
        ],
      });
      const syncOnce = () => readOrders(client);

      await expect(syncOnce()).rejects.toBeInstanceOf(DDoSProtection);
      await expect(syncOnce()).resolves.toHaveLength(2);
      expect(requests.map((r) => r.endpoint)).toEqual([
        'Assets',
        'AssetPairs',
        ...Array(9).fill('ClosedOrders'),
      ]);
    });

    it.each([
      ['the parsing of an order', 'parseOrder', new Error(SECRET_TEXT)],
      ['the parsing of an order', 'parseOrder', new TypeError(SECRET_TEXT)],
      [
        'the market lookup',
        'resolveMarketByAltnameOrId',
        new Error(SECRET_TEXT),
      ],
      [
        'the market lookup',
        'resolveMarketByAltnameOrId',
        new TypeError(SECRET_TEXT),
      ],
    ] as const)(
      'should not retry a plain error in %s (%s: %p), nor take it for an order to leave out',
      async (_name, method, mistake) => {
        const { error, pageParams, logged } = await sync(
          manyPages(2),
          {},
          (exchange) =>
            jest.spyOn(exchange, method).mockImplementation(() => {
              throw mistake;
            }),
        );

        expect(error).toBe(mistake);
        expect(pageParams).toHaveLength(1);
        expect(logged).not.toContain('is not saved');
      },
    );

    it.each([true, false])(
      "should put ccxt's throttle back to %s after a success and a failure",
      async (enabled) => {
        for (const pages of [manyPages(1), [refuse('EAPI:Invalid key')]]) {
          let client: kraken;
          await sync(pages, {}, (exchange) => {
            client = exchange;
            exchange.enableRateLimit = enabled;
          });

          expect(client.enableRateLimit).toBe(enabled);
        }
      },
    );
  });

  describe('failures', () => {
    // With the number of times that a page is asked for: only a rate limit is retried
    const refusals = [
      ['EGeneral:Permission denied', PermissionDenied, 1],
      ['EAPI:Invalid key', AuthenticationError, 1],
      ['EAPI:Invalid nonce', InvalidNonce, 1],
      ['EService:Timeout', ExchangeNotAvailable, 1],
      ['EGlobal:Rate limit exceeded', RateLimitExceeded, 3],
      ['EAPI:Rate limit exceeded', DDoSProtection, 3],
      ['EUnknown:Something', ExchangeError, 1],
    ] as const;

    describe.each(refusals)('on %s', (kraken, errorClass, attempts) => {
      it.each([
        ['the first page', []],
        ['page two', [jsonAnswer(pageOne)]],
      ])(
        'should fail with the class of ccxt on %s',
        async (_name, pages: FakeAnswer[]) => {
          const { orders, error, endpoints, logged } = await sync([
            ...pages,
            // One more than may be asked for
            ...Array<FakeAnswer>(attempts + 1).fill(refuse(kraken)),
          ]);

          expect(orders).toBeUndefined();
          expect(error.constructor).toBe(errorClass);
          expect(error.message).not.toContain(kraken);
          expect(endpoints).toHaveLength(2 + pages.length + attempts);
          expect(logged).toContain(errorClass.name);
        },
      );

      it.each([
        ['Assets', ['Assets']],
        ['AssetPairs', ['Assets', 'AssetPairs']],
      ])(
        'should fail before any ClosedOrders call on %s',
        async (endpoint, expected) => {
          const { orders, error, endpoints } = await sync(
            [jsonAnswer(pageTwo)],
            { [endpoint]: refuse(kraken) },
          );

          expect(orders).toBeUndefined();
          expect(error.constructor).toBe(errorClass);
          expect(endpoints).toEqual(expected);
        },
      );
    });

    it.each([
      ['no error list', { result: { closed: {} } }],
      ['no result', { error: [] }],
      ['a null result', { error: [], result: null }],
      ['no closed orders', { error: [], result: {} }],
      ['closed orders that are a text', { error: [], result: { closed: 'x' } }],
      [
        'a cursor that is not a text',
        krakenOrdersPage({}, { cursor: { next: { a: 1 } } }),
      ],
    ])('should fail on a page with %s', async (_name, body) => {
      for (const pages of [[], [jsonAnswer(pageOne)]]) {
        const { orders, error } = await sync([...pages, jsonAnswer(body)]);

        expect(orders).toBeUndefined();
        expect(error.constructor).toBe(ExchangeNotAvailable);
      }
    });

    it.each(['Assets', 'AssetPairs'])(
      'should fail if %s has no result',
      async (endpoint) => {
        const { error, endpoints } = await sync([jsonAnswer(pageTwo)], {
          [endpoint]: jsonAnswer({ error: [] }),
        });

        expect(error.constructor).toBe(ExchangeNotAvailable);
        expect(endpoints).not.toContain('ClosedOrders');
      },
    );

    it.each([
      ['the cursor before', ['a', 'a'], 2],
      ['an older cursor', ['a', 'b', 'a'], 3],
    ])(
      'should fail on a page that repeats %s',
      async (_name, cursors, calls) => {
        const { orders, error, pageParams } = await sync(
          cursors.map((next) =>
            jsonAnswer(
              krakenOrdersPage({ 'O-1': 1700000000 }, { cursor: { next } }),
            ),
          ),
        );

        expect(orders).toBeUndefined();
        expect(error.constructor).toBe(ExchangeNotAvailable);
        expect(pageParams).toHaveLength(calls);
      },
    );

    const dropped = droppedAnswer(
      new TypeError(SECRET_TEXT, {
        cause: Object.assign(new Error(SECRET_TEXT), {
          code: 'UND_ERR_SOCKET',
        }),
      }),
    );
    it.each<[string, FakeAnswer[], Record<string, FakeAnswer>]>([
      ['Assets', [], { Assets: dropped }],
      ['page two', [jsonAnswer(pageOne), dropped], {}],
    ])(
      'should fail with a network error if the connection drops in the answer to %s',
      async (_name, pages, others) => {
        const { orders, error, logged } = await sync(pages, others);

        expect(orders).toBeUndefined();
        expect(error.constructor).toBe(NetworkError);
        expect(logged).toContain(
          'NetworkError < TypeError < Error UND_ERR_SOCKET',
        );
      },
    );

    it('should fail on a page that is not from the API', async () => {
      const { error } = await sync([
        jsonAnswer(pageOne),
        async () => new Response(`<p>${SECRET_TEXT}</p>`),
      ]);

      expect(error.constructor).toBe(ExchangeNotAvailable);
    });
  });
});
