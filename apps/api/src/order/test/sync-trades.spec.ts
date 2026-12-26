import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';
import { SyncMode } from '@lib/exchange/exchange.base';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import {
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenAccount,
  krakenKeyInfo,
  krakenMarketAnswers,
  krakenTrade,
  krakenTradesAccount,
} from '@lib/exchange/stubs';
import { OrderService } from '@order/order.service';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import { userId } from '@order/stubs';
import { syncTables } from '@order/stubs/sync-tables';

const cipher = new SecretCipherService({
  get: (name: string) =>
    name === ACCESS_KEY_ENCRYPTION_KEY
      ? TEST_ACCESS_KEY_ENCRYPTION_KEY
      : undefined,
} as unknown as ConfigService);
const SECRET = Buffer.from('the-exchange-secret').toString('base64');
const TEXT = 'text-of-the-exchange';

const seconds = (time: string) => new Date(time).getTime() / 1000;
const now = '2024-03-01T12:00:00.000Z';
const nextDay = '2024-03-02T12:00:00.000Z';
const range = [
  new Date('2024-01-15T00:00:00Z'),
  new Date('2024-01-20T00:00:00Z'),
];

// Trade => its order, its time, and other fields
type Trades = Record<string, [string, string, object?]>;
// Order => when it was opened and closed, and other fields
type Orders = Record<string, [string, string, object?]>;

// The real services and the real Kraken client, on a faked network and with tables in memory
describe('The trades of a sync', () => {
  let tables: ReturnType<typeof syncTables>;
  let service: OrderSyncJobService;
  let logSpies: jest.SpyInstance[];

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(now),
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    logSpies = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    tables = syncTables();
    service = new OrderSyncJobService(
      tables.prisma,
      new OrderService(tables.prisma, cipher),
      { get: () => undefined } as unknown as ConfigService,
    );
  });
  afterEach(() => {
    const log = logSpies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
    expect(log).not.toContain(TEXT);
    expect(log).not.toContain(SECRET);
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const orders: Orders = {
    BEFORE: ['2024-01-01T00:00:00Z', '2024-01-10T00:00:00Z'],
    STRADDLES: ['2024-01-05T00:00:00Z', '2024-01-17T00:00:00Z'],
    INSIDE: ['2024-01-16T00:00:00Z', '2024-01-17T00:00:00Z'],
    'CLOSES-AFTER': ['2024-01-18T00:00:00Z', '2024-02-10T00:00:00Z'],
  };
  const trades: Trades = {
    'T-BEFORE': ['BEFORE', '2024-01-09T00:00:00Z'],
    'T-EARLY': ['STRADDLES', '2024-01-06T00:00:00Z'],
    'T-LATE': ['STRADDLES', '2024-01-17T00:00:00Z'],
    'T-INSIDE': ['INSIDE', '2024-01-16T12:00:00Z'],
    'T-OPEN': ['CLOSES-AFTER', '2024-01-19T00:00:00Z'],
    'T-AFTER': ['CLOSES-AFTER', '2024-02-09T00:00:00Z'],
  };
  const all = Object.keys(trades).sort();

  /** Run a whole sync of an account with these orders and trades, and give its job and requests */
  const sync = async (
    syncMode: SyncMode,
    {
      account = [orders, trades],
      answers = {},
      pageSize,
      keyId = 7,
    }: {
      account?: [Orders, Trades];
      answers?: Record<string, FakeAnswer>;
      pageSize?: number;
      keyId?: number;
    } = {},
  ) => {
    const [accountOrders, accountTrades] = account;
    const client = new KrakenExchange({
      userId,
      accessKeyId: keyId,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'the-exchange-key',
      secret: SECRET,
    });
    const requests = fakeNetwork(client.exchange, {
      ...krakenMarketAnswers,
      GetApiKeyInfo: jsonAnswer(krakenKeyInfo()),
      ClosedOrders: krakenAccount(
        Object.fromEntries(
          Object.entries(accountOrders).map(
            ([id, [opened, closed, changes]]) => [
              id,
              {
                opentm: seconds(opened),
                closetm: seconds(closed),
                trades: Object.keys(accountTrades).filter(
                  (trade) => accountTrades[trade][0] === id,
                ),
                ...changes,
              },
            ],
          ),
        ),
      ),
      ...krakenTradesAccount(
        Object.fromEntries(
          Object.entries(accountTrades).map(([id, [order, time, changes]]) => [
            id,
            krakenTrade(order, seconds(time), changes),
          ]),
        ),
        pageSize,
      ),
      ...answers,
    });
    jest.spyOn(ExchangeFactory, 'create').mockReturnValue(client);

    const { jobId } = await service.start(
      userId,
      {
        id: keyId,
        userId,
        key: 'the-exchange-key',
        secret: cipher.encrypt(SECRET),
        exchange: ExchangeNameEnum.KRAKEN,
      } as AccessKey,
      syncMode,
      ...range,
    );
    await service.waitForJobs();
    // Without the key check
    const calls = requests.filter(({ method }) => method === 'POST').slice(2);
    return {
      job: await service.getJob(userId, String(jobId)),
      endpoints: calls.map(({ endpoint }) => endpoint),
      windows: calls
        .filter(({ params }) => params.end)
        .map(({ endpoint, params: { start, end } }) => [endpoint, start, end]),
      askedById: calls
        .filter(({ endpoint }) => endpoint === 'QueryTrades')
        .map(({ params }) => params.txid.split(',')),
    };
  };
  const stored = () =>
    tables.trades.map(({ tradeId }) => tradeId as string).sort();
  const without = (...ids: string[]) => all.filter((id) => !ids.includes(id));

  it.each([SyncMode.ALL, SyncMode.RECENT])(
    'should all be read by a first %s, after the orders and to the same end, with none by id',
    async (syncMode) => {
      const { job, windows, askedById } = await sync(syncMode, { pageSize: 4 });

      expect(windows).toEqual([
        ['ClosedOrders', '0', '1709294401'],
        ['TradesHistory', '0', '1709294401'],
        ['TradesHistory', '0', '1709294401'],
      ]);
      expect(askedById).toEqual([]);
      expect(stored()).toEqual(all);
      expect(job).toMatchObject({
        state: 'DONE',
        part: null,
        savedCount: 4,
        savedTradeCount: 6,
        skippedTradeCount: 0,
        marginTradeCount: 0,
        notSaved: [],
      });
    },
  );

  it('should be stored with the user, the key, the exchange and the id of the order', async () => {
    await sync(SyncMode.ALL, {
      account: [{}, { 'T-1': ['O-1', '2024-01-16T00:00:00Z'] }],
    });

    expect(tables.trades).toEqual([
      expect.objectContaining({
        userId,
        accessKeyId: 7,
        exchange: 'KRAKEN',
        source: 'TRADES',
        tradeId: 'T-1',
        orderId: 'O-1',
        symbol: 'BTC/USD',
        datetime: new Date('2024-01-16T00:00:00Z'),
      }),
    ]);
  });

  it('should be those of the period with RANGE, and by id those made before it of the orders closed in it', async () => {
    const { job, windows, askedById } = await sync(SyncMode.RANGE);

    expect(windows).toEqual([
      ['ClosedOrders', '1705276799', '1705708801'],
      ['TradesHistory', '1705276799', '1705708801'],
    ]);
    expect(askedById).toEqual([['T-EARLY']]);
    expect(stored()).toEqual(without('T-BEFORE', 'T-AFTER'));
    // Its order closes after the period, so it is not stored yet
    expect(tables.orders.map(({ orderId }) => orderId).sort()).toEqual([
      'INSIDE',
      'STRADDLES',
    ]);
    // A page for the orders, one for the trades and the batch by id
    expect(job).toMatchObject({ savedTradeCount: 4, pagesRead: 3 });
  });

  it('should not count as read if they were fetched by id', async () => {
    await sync(SyncMode.RANGE);

    const { job, windows, askedById } = await sync(SyncMode.RECENT);

    expect(
      windows.filter(([endpoint]) => endpoint === 'TradesHistory'),
    ).toEqual([
      ['TradesHistory', '1705708799', '1709294401'],
      ['TradesHistory', '0', '1705276800'],
    ]);
    expect(askedById).toEqual([]);
    expect(stored()).toEqual(all);
    expect(job).toMatchObject({ savedTradeCount: 2 });
    expect(tables.orders).toHaveLength(4);
  });

  it('should be read by a normal RECENT only since the last sync, with none by id for an order opened before it', async () => {
    const open: Trades = { 'T-1': ['LONG', '2024-02-02T00:00:00Z'] };
    await sync(SyncMode.RECENT, { account: [{}, open] });
    jest.setSystemTime(new Date(nextDay));

    const { windows, askedById, job } = await sync(SyncMode.RECENT, {
      account: [
        { LONG: ['2024-02-01T00:00:00Z', '2024-03-02T00:00:00Z'] },
        { ...open, 'T-2': ['LONG', '2024-03-02T00:00:00Z'] },
      ],
    });

    expect(windows).toEqual([
      ['ClosedOrders', '1709294099', '1709380801'],
      ['TradesHistory', '1709294099', '1709380801'],
    ]);
    expect(askedById).toEqual([]);
    expect(job).toMatchObject({ savedCount: 1, savedTradeCount: 1 });
    expect(stored()).toEqual(['T-1', 'T-2']);
  });

  it('should be asked for by id at most 20 in one call', async () => {
    const ids = Array.from({ length: 45 }, (_, i) => `T-${i}`);
    const { askedById, job } = await sync(SyncMode.RANGE, {
      account: [
        orders,
        Object.fromEntries(
          ids.map((id) => [id, ['STRADDLES', '2024-01-06T00:00:00Z']]),
        ),
      ],
    });

    expect(askedById.map((asked) => asked.length)).toEqual([20, 20, 5]);
    expect(job).toMatchObject({ savedTradeCount: 45 });
  });

  it('should be found for more orders than one batch holds', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => String(i));
    const { job } = await sync(SyncMode.RANGE, {
      account: [
        Object.fromEntries(
          ids.map((id) => [
            `O-${id}`,
            ['2024-01-05T00:00:00Z', '2024-01-17T00:00:00Z'],
          ]),
        ),
        Object.fromEntries(
          ids.map((id) => [`T-${id}`, [`O-${id}`, '2024-01-06T00:00:00Z']]),
        ),
      ],
    });

    expect(job).toMatchObject({ state: 'DONE', savedTradeCount: 120 });
  });

  it('should be left out and counted if on margin, and never asked for by id', async () => {
    const margin = { margin: '10.0', leverage: '5' };
    const account: [Orders, Trades] = [
      {
        MARGIN: [
          ...(orders.STRADDLES.slice(0, 2) as [string, string]),
          {
            descr: {
              pair: 'XBTUSD',
              type: 'buy',
              ordertype: 'limit',
              price: '100.0',
              leverage: '5:1',
              order: 'buy 1.0 XBTUSD @ limit 100.0 with 5:1 leverage',
            },
          },
        ],
      },
      {
        'M-EARLY': ['MARGIN', '2024-01-06T00:00:00Z', margin],
        'M-LATE': ['MARGIN', '2024-01-16T00:00:00Z', margin],
      },
    ];

    for (const [mode, marginTradeCount] of [
      [SyncMode.RANGE, 1],
      [SyncMode.RANGE, 1],
      [SyncMode.ALL, 2],
    ] as const) {
      const { job, askedById } = await sync(mode, { account });

      expect(askedById).toEqual([]);
      expect(job).toMatchObject({
        state: 'DONE',
        marginTradeCount,
        savedTradeCount: 0,
        skippedTradeCount: 0,
        notSaved: [],
      });
    }
    expect(stored()).toEqual([]);
    expect(tables.orders).toHaveLength(1);
  });

  it('should not fail the sync if Kraken does not return one, or one cannot be read', async () => {
    const { job } = await sync(SyncMode.RANGE, {
      account: [
        {
          ...orders,
          STRADDLES: [
            ...(orders.STRADDLES.slice(0, 2) as [string, string]),
            { trades: ['T-EARLY', 'GONE', 'ODD-EARLY'] },
          ],
        },
        {
          ...trades,
          'ODD-EARLY': ['STRADDLES', '2024-01-06T00:00:00Z', { cost: 'x' }],
          'ODD-LATE': ['INSIDE', '2024-01-16T00:00:00Z', { price: '#5.0' }],
        },
      ],
    });

    expect(job).toMatchObject({
      state: 'DONE',
      savedTradeCount: 4,
      notSaved: [
        { tradeId: 'ODD-LATE', reason: 'its price cannot be read' },
        { tradeId: 'GONE', reason: 'the exchange did not return it' },
        { tradeId: 'ODD-EARLY', reason: 'its cost cannot be read' },
      ],
    });
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      'Trade "GONE" is not saved: the exchange did not return it',
    );
  });

  it('should leave out only the one whose id does not fit, and list it by a part of the id', async () => {
    const { job } = await sync(SyncMode.ALL, {
      account: [
        orders,
        {
          'T-1': ['INSIDE', '2024-01-16T00:00:00Z'],
          ['X'.repeat(257)]: ['INSIDE', '2024-01-16T00:00:00Z'],
          'T-2': ['Y'.repeat(257), '2024-01-16T00:00:00Z'],
        },
      ],
    });

    expect(job).toMatchObject({
      state: 'DONE',
      savedTradeCount: 1,
      skippedTradeCount: 0,
      notSaved: [
        { tradeId: `${'X'.repeat(64)}...`, reason: 'its id is too long' },
        { tradeId: 'T-2', reason: 'its order id is too long' },
      ],
    });
    expect(stored()).toEqual(['T-1']);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      `Trade "${'X'.repeat(64)}..." is not saved: its id is too long`,
    );
  });

  it('should be stored once if two keys of one account read them', async () => {
    await sync(SyncMode.ALL);

    const { job } = await sync(SyncMode.ALL, { keyId: 8 });

    expect(job).toMatchObject({ savedTradeCount: 0, skippedTradeCount: 6 });
    expect(stored()).toEqual(all);
  });

  it('should not be taken as stored for those of another user or exchange', async () => {
    const other = { tradeId: 'T-EARLY', symbol: 'BTC/USD' };
    tables.trades.push(
      { ...other, userId: userId + 1, exchange: 'KRAKEN' },
      { ...other, userId, exchange: 'BINANCE' },
    );

    const { askedById, job } = await sync(SyncMode.RANGE);

    expect(askedById).toEqual([['T-EARLY']]);
    expect(job).toMatchObject({ savedTradeCount: 4 });
  });

  it.each(['TradesHistory', 'QueryTrades'])(
    'should name the part, and keep the orders, if %s fails, and be completed by the next sync',
    async (endpoint) => {
      const { job } = await sync(SyncMode.RANGE, {
        answers: {
          [endpoint]: jsonAnswer({
            error: ['EGeneral:Permission denied'],
            text: TEXT,
          }),
        },
      });

      expect(job).toMatchObject({
        state: 'FAILED',
        part: 'TRADES',
        savedCount: 2,
        message: expect.stringMatching(
          /^The sync of the trades failed\. .*"Query closed orders & trades"/,
        ),
      });
      expect(tables.orders).toHaveLength(2);

      // Its orders are all stored already
      const next = await sync(SyncMode.RANGE);
      expect(next.job).toMatchObject({ state: 'DONE', savedCount: 0 });
      expect(stored()).toEqual(without('T-BEFORE', 'T-AFTER'));
    },
  );

  it('should be named as the part if what is not read yet cannot be looked up', async () => {
    const find = tables.syncProgress.findMany.getMockImplementation();
    tables.syncProgress.findMany.mockImplementation((query) =>
      query.where.part === 'TRADES'
        ? Promise.reject(new Error('no connection'))
        : find(query),
    );

    const { job } = await sync(SyncMode.RECENT);

    expect(job).toMatchObject({
      state: 'FAILED',
      part: 'TRADES',
      savedCount: 4,
      message: 'The sync of the trades failed. Internal server error',
    });
  });

  it('should not be saved by id once the job is marked as failed', async () => {
    const { job, endpoints } = await sync(SyncMode.RANGE, {
      answers: {
        QueryTrades: async () => {
          Object.assign(tables.jobs[0], {
            state: 'FAILED',
            message: 'Stopped',
          });
          return jsonAnswer({
            error: [],
            result: {
              'T-EARLY': krakenTrade(
                'STRADDLES',
                seconds(trades['T-EARLY'][1]),
              ),
            },
          })();
        },
      },
    });

    expect(endpoints.at(-1)).toBe('QueryTrades');
    expect(job).toMatchObject({ state: 'FAILED', message: 'Stopped' });
    expect(stored()).not.toContain('T-EARLY');
  });

  it('should move `updatedAt` with each batch by id', async () => {
    const ages: number[] = [];
    const limitMs = service.timeoutMs;
    const ids = Array.from({ length: 60 }, (_, i) => `T-${i}`);
    const { job } = await sync(SyncMode.RANGE, {
      account: [
        {
          STRADDLES: [
            ...(orders.STRADDLES.slice(0, 2) as [string, string]),
            { trades: ids },
          ],
        },
        {},
      ],
      answers: {
        QueryTrades: async () => {
          ages.push(Date.now() - tables.jobs[0].updatedAt.getTime());
          // Each call almost takes the limit; all of them take more
          jest.setSystemTime(Date.now() + limitMs - 1000);
          await service.failDeadJobs();
          return jsonAnswer({ error: [], result: {} })();
        },
      },
    });

    expect(ages).toEqual([0, 0, 0]);
    expect(job).toMatchObject({ state: 'DONE' });
  });
});
