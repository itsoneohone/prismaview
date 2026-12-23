import { Logger } from '@nestjs/common';
import {
  AuthenticationError,
  ExchangeError,
  ExchangeNotAvailable,
  InvalidNonce,
  NetworkError,
  PermissionDenied,
  RateLimitExceeded,
} from 'ccxt';
import { lastValueFrom } from 'rxjs';
import { ExchangeNameEnum } from '@/generated/prisma/client';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import {
  droppedAnswer,
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenMarketAnswers,
  krakenOrder,
  krakenOrdersPage,
} from '@lib/exchange/stubs';

const SECRET_TEXT = 'secret text';
const start = new Date('2024-01-01T00:00:00.000Z');
const end = new Date('2024-02-01T00:00:00.000Z');

const firstPageParams = {
  trades: 'true',
  start: '1704067200',
  end: '1706745600',
  with_cursor: 'true',
};

// Two pages, most recent first, as Kraken sends them
const pageOne = krakenOrdersPage(
  { 'O-4': 1700000400, 'O-3': 1700000300 },
  { cursor: { next: 'cursor-2' } },
);
const pageTwo = krakenOrdersPage({ 'O-2': 1700000200, 'O-1': 1700000100 });

describe('KrakenExchange.syncOrders', () => {
  let logSpies: jest.SpyInstance[];

  beforeEach(() => {
    logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
      (level) => jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createClient = () =>
    new KrakenExchange({
      userId: 1,
      accessKeyId: 1,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'theapikeyoftheuser000000',
      secret: 'thesecretoftheuser000000',
    });

  // Sync with these answers to `ClosedOrders`, one for each request, or to other endpoints
  const sync = async (
    pages: FakeAnswer[],
    others: Record<string, FakeAnswer> = {},
  ) => {
    const client = createClient();
    const { exchange } = client;
    const requests = fakeNetwork(exchange, {
      ...krakenMarketAnswers,
      ClosedOrders: pages,
      ...others,
    });
    const before = [exchange.fetch, exchange.onRestResponse];

    let orders: any[];
    let error: any;
    try {
      orders = await lastValueFrom(client.syncOrders(start, end));
    } catch (err) {
      error = err;
    }

    // Whatever happens, these hold for every sync
    expect([exchange.fetch, exchange.onRestResponse]).toEqual(before);
    for (const { headers } of requests) {
      expect(headers['Accept-Encoding']).toBe('identity');
    }
    const logged = logSpies.flatMap((spy) => spy.mock.calls.flat());
    for (const entry of logged) {
      expect(typeof entry).toBe('string');
      expect(entry).not.toMatch(/secret text|E[A-Z][a-z]+:|"error"|cursor-/);
    }
    return {
      orders,
      error,
      logged: logged.join('\n'),
      endpoints: requests.map(({ endpoint }) => endpoint),
      pageParams: requests
        .filter(({ endpoint }) => endpoint === 'ClosedOrders')
        .map(({ params }) => params),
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

    it.each([
      ['no cursor', {}],
      ['a null cursor', { cursor: null }],
      ['a cursor without next', { cursor: {} }],
      ['a null next', { cursor: { next: null } }],
      ['an empty next', { cursor: { next: '' } }],
    ])('should end at a page with %s', async (_name, rest) => {
      const { orders, pageParams } = await sync([
        // `count` says that there is more, which must not matter
        jsonAnswer(krakenOrdersPage({ 'O-1': 1 }, { count: 500, ...rest })),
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

    it('should make no request before it is subscribed to', () => {
      const client = createClient();
      const requests = fakeNetwork(client.exchange, {});

      client.syncOrders(start, end);

      expect(requests).toEqual([]);
    });
  });

  describe('failures', () => {
    const refusals = [
      ['EGeneral:Permission denied', PermissionDenied],
      ['EAPI:Invalid key', AuthenticationError],
      ['EAPI:Invalid nonce', InvalidNonce],
      ['EService:Timeout', ExchangeNotAvailable],
      ['EGlobal:Rate limit exceeded', RateLimitExceeded],
      ['EUnknown:Something', ExchangeError],
    ] as const;
    const refuse = (error: string) =>
      jsonAnswer({ error: [error], text: SECRET_TEXT });

    describe.each(refusals)('on %s', (kraken, errorClass) => {
      it.each([
        ['the first page', [refuse(kraken)]],
        ['page two', [jsonAnswer(pageOne), refuse(kraken)]],
      ])(
        'should fail with the class of ccxt on %s',
        async (_name, pages: FakeAnswer[]) => {
          const { orders, error, endpoints, logged } = await sync(pages);

          expect(orders).toBeUndefined();
          expect(error.constructor).toBe(errorClass);
          expect(error.message).not.toContain(kraken);
          expect(endpoints).toHaveLength(2 + pages.length);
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
            jsonAnswer(krakenOrdersPage({ 'O-1': 1 }, { cursor: { next } })),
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
