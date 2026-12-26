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
  krakenLedgerAccount,
  krakenLedgerRow,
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
const AMOUNT = '987.6543';

const seconds = (time: string) => new Date(time).getTime() / 1000;
const now = '2024-03-01T12:00:00.000Z';
const nextDay = '2024-03-02T12:00:00.000Z';
const range = [
  new Date('2024-01-15T00:00:00Z'),
  new Date('2024-01-20T00:00:00Z'),
];
const WITH_LEDGER = ['query-closed-trades', 'query-ledger'];
const WITHOUT_LEDGER = ['query-closed-trades'];

// Row => its time, and other fields
type Ledger = Record<string, [string, object?]>;

// The real services and the real Kraken client, on a faked network and with tables in memory
describe('The ledger of a sync', () => {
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
    for (const secret of [TEXT, SECRET, AMOUNT]) {
      expect(log).not.toContain(secret);
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const ledger: Ledger = {
    'L-1': ['2024-01-10T00:00:00Z'],
    'L-2': ['2024-01-16T00:00:00Z'],
    'L-3': ['2024-01-17T00:00:00Z'],
    'L-4': ['2024-01-18T00:00:00Z'],
    'L-5': ['2024-02-10T00:00:00Z'],
  };
  const all = Object.keys(ledger);

  /** Run a whole sync of an account with this ledger, and give its job and requests */
  const sync = async (
    syncMode: SyncMode,
    {
      account = ledger,
      answers = {},
      pageSize = 2,
      keyId = 7,
      permissions = WITH_LEDGER,
      failsAfter = Infinity,
    }: {
      account?: Ledger;
      answers?: Record<string, FakeAnswer>;
      pageSize?: number;
      keyId?: number;
      permissions?: string[];
      // How many pages of the ledger Kraken gives before the connection fails
      failsAfter?: number;
    } = {},
  ) => {
    const client = new KrakenExchange({
      userId,
      accessKeyId: keyId,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'the-exchange-key',
      secret: SECRET,
    });
    const ledgerAccount = krakenLedgerAccount(
      Object.fromEntries(
        Object.entries(account).map(([id, [time, changes]]) => [
          id,
          krakenLedgerRow(seconds(time), { amount: AMOUNT, ...changes }),
        ]),
      ),
      pageSize,
    );
    let pages = 0;
    const requests = fakeNetwork(client.exchange, {
      ...krakenMarketAnswers,
      GetApiKeyInfo: jsonAnswer(krakenKeyInfo(permissions)),
      ClosedOrders: krakenAccount({}),
      ...krakenTradesAccount({
        'T-1': krakenTrade('O-1', seconds('2024-01-16T00:00:00Z')),
      }),
      Ledgers: (params) => {
        pages += 1;
        return pages > failsAfter
          ? Promise.reject(new TypeError(TEXT))
          : ledgerAccount(params);
      },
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
    return {
      job: await service.getJob(userId, String(jobId)),
      endpoints: requests
        .filter(({ method }) => method === 'POST')
        .map(({ endpoint }) => endpoint),
      windows: requests
        .filter(({ endpoint }) => endpoint === 'Ledgers')
        .map(({ params: { start, end } }) => [start, end]),
    };
  };
  const stored = () =>
    tables.ledger.map(({ ledgerId }) => ledgerId as string).sort();
  const progress = () =>
    tables.progress.filter(({ part }) => part === 'LEDGER');

  const whole = ['0', '1709294401'];

  it.each<[SyncMode, string[][], string[]]>([
    [SyncMode.ALL, [whole, whole, whole], all],
    [SyncMode.RECENT, [whole, whole, whole], all],
    [
      SyncMode.RANGE,
      Array(2).fill(['1705276799', '1705708801']),
      ['L-2', 'L-3', 'L-4'],
    ],
  ])(
    'should be read by a first %s, after the trades and to the same end',
    async (syncMode, windows, expected) => {
      const { job, endpoints, ...asked } = await sync(syncMode);

      expect(endpoints).toEqual([
        // The key check, with one call for the list of permissions
        'ClosedOrders',
        'GetApiKeyInfo',
        'ClosedOrders',
        'TradesHistory',
        ...windows.map(() => 'Ledgers'),
      ]);
      expect(asked.windows).toEqual(windows);
      expect(stored()).toEqual(expected);
      expect(job).toMatchObject({
        state: 'DONE',
        part: null,
        pagesRead: 2 + windows.length,
        savedTradeCount: 1,
        savedLedgerCount: expected.length,
        skippedLedgerCount: 0,
        notSaved: [],
        message: null,
      });
      expect(progress()).toEqual([
        expect.objectContaining({ finishedAt: expect.any(Date) }),
      ]);
    },
  );

  it('should be stored with the user, the key and the exchange, and built', async () => {
    await sync(SyncMode.ALL, {
      account: { 'L-1': ['2024-01-16T00:00:00Z', { asset: 'XXBT' }] },
    });

    expect(tables.ledger).toEqual([
      expect.objectContaining({
        userId,
        accessKeyId: 7,
        exchange: 'KRAKEN',
        ledgerId: 'L-1',
        refid: 'RAAAAA-BBBBB-CCCCCC',
        datetime: new Date('2024-01-16T00:00:00Z'),
        type: 'deposit',
        currency: 'BTC',
        exchangeCurrency: 'XXBT',
        isBuilt: true,
        builtTradeId: null,
        builtTransferId: tables.transfers[0].id,
      }),
    ]);
  });

  it('should be read by a normal RECENT only since the last sync', async () => {
    await sync(SyncMode.RECENT);
    jest.setSystemTime(new Date(nextDay));

    const { job, windows } = await sync(SyncMode.RECENT, {
      account: { ...ledger, 'L-6': ['2024-03-02T00:00:00Z'] },
    });

    expect(windows).toEqual([['1709294099', '1709380801']]);
    expect(job).toMatchObject({ savedLedgerCount: 1, skippedLedgerCount: 0 });
  });

  it('should be read by RECENT before and after an earlier RANGE', async () => {
    await sync(SyncMode.RANGE);

    const { job, windows } = await sync(SyncMode.RECENT);

    expect(windows).toEqual([
      ['1705708799', '1709294401'],
      ['0', '1705276800'],
    ]);
    expect(job).toMatchObject({ savedLedgerCount: 2 });
    expect(stored()).toEqual(all);
  });

  it.each([SyncMode.ALL, SyncMode.RECENT, SyncMode.RANGE])(
    'should be completed by the next RECENT if a %s stops in the middle',
    async (syncMode) => {
      const stopped = await sync(syncMode, { failsAfter: 1 });

      expect(stopped.job).toMatchObject({
        state: 'FAILED',
        part: 'LEDGER',
        savedTradeCount: 1,
        savedLedgerCount: 2,
        message:
          'The sync of the ledger failed. Could not reach the exchange to check the key. Try again.',
      });
      const oldest = syncMode === SyncMode.RANGE ? 'L-3' : 'L-4';
      expect(stored()).toHaveLength(2);
      expect(progress()).toEqual([
        expect.objectContaining({
          reachedBackTo: new Date(ledger[oldest][0]),
          finishedAt: null,
        }),
      ]);

      const { job, windows } = await sync(SyncMode.RECENT);

      // It meets again only the row at whose time the first one stopped
      expect(job).toMatchObject({
        state: 'DONE',
        savedLedgerCount: 3,
        skippedLedgerCount: 1,
      });
      expect(windows.at(-1)).toEqual([
        '0',
        String(seconds(ledger[oldest][0]) + 1),
      ]);
      expect(stored()).toEqual(all);
    },
  );

  it('should be stored once if it is read twice, or by two keys of one account', async () => {
    await sync(SyncMode.ALL);

    for (const keyId of [7, 8]) {
      const { job } = await sync(SyncMode.ALL, { keyId });

      expect(job).toMatchObject({
        state: 'DONE',
        savedLedgerCount: 0,
        skippedLedgerCount: 5,
      });
    }
    expect(stored()).toEqual(all);
  });

  it('should be read whole by a second key, which has its own progress', async () => {
    await sync(SyncMode.RECENT);

    const { windows } = await sync(SyncMode.RECENT, { keyId: 8 });

    expect(windows).toEqual([whole, whole, whole]);
  });

  it('should be stored next to rows of another user or exchange with the same ids', async () => {
    tables.ledger.push(
      { ledgerId: 'L-1', userId: userId + 1, exchange: 'KRAKEN' },
      { ledgerId: 'L-1', userId, exchange: 'BINANCE' },
    );

    const { job } = await sync(SyncMode.ALL);

    expect(job).toMatchObject({ savedLedgerCount: 5, skippedLedgerCount: 0 });
  });

  it('should leave out only the row whose id does not fit, and list it by a part of the id', async () => {
    const time = '2024-01-16T00:00:00Z';
    const { job } = await sync(SyncMode.ALL, {
      account: {
        ['X'.repeat(256)]: [time],
        ['Y'.repeat(257)]: [time],
        // Cut in the middle of a character, the list could not be stored
        [`${'Z'.repeat(63)}${'\u{1F600}'.repeat(100)}`]: [time],
        'L-1': [time],
      },
      pageSize: 4,
    });

    const reason = 'its id is too long';
    expect(job).toMatchObject({
      state: 'DONE',
      savedLedgerCount: 2,
      skippedLedgerCount: 0,
      notSaved: [
        { ledgerId: `${'Y'.repeat(64)}...`, reason },
        { ledgerId: `${'Z'.repeat(63)}...`, reason },
      ],
    });
    expect(stored()).toEqual(['L-1', 'X'.repeat(256)]);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      `Ledger row "${'Y'.repeat(64)}..." is not saved: ${reason}`,
    );
  });

  it('should be stored whatever the type and the coin, and list a row that cannot be read', async () => {
    const { job } = await sync(SyncMode.ALL, {
      account: {
        NEW: ['2024-01-16T00:00:00Z', { type: 'new', subtype: 'newer' }],
        COIN: ['2024-01-16T00:00:00Z', { asset: 'NEWCOIN' }],
        ODD: ['2024-01-16T00:00:00Z', { amount: `#${AMOUNT}` }],
      },
    });

    expect(job).toMatchObject({
      state: 'DONE',
      savedLedgerCount: 2,
      skippedLedgerCount: 0,
      notSaved: [{ ledgerId: 'ODD', reason: 'its amount cannot be read' }],
    });
    expect(stored()).toEqual(['COIN', 'NEW']);
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      'Ledger row "ODD" is not saved: its amount cannot be read',
    );
  });

  it.each([SyncMode.ALL, SyncMode.RECENT, SyncMode.RANGE])(
    'should be left out by %s for a key without the permission, and all be read once it has it',
    async (syncMode) => {
      const { job, endpoints } = await sync(syncMode, {
        permissions: WITHOUT_LEDGER,
      });

      expect(endpoints).toEqual([
        'ClosedOrders',
        'GetApiKeyInfo',
        'ClosedOrders',
        'TradesHistory',
      ]);
      expect(job).toMatchObject({
        state: 'DONE',
        part: null,
        savedTradeCount: 1,
        savedLedgerCount: 0,
        message:
          'The ledger was left out, because this access key does not have the permission "Query ledger entries". Turn it on, then sync with RECENT to read the ledger.',
      });
      expect(progress()).toEqual([]);

      jest.setSystemTime(new Date(nextDay));
      const next = await sync(SyncMode.RECENT);

      expect(next.windows).toEqual(Array(3).fill(['0', '1709380801']));
      expect(next.job).toMatchObject({ savedLedgerCount: 5, message: null });
    },
  );

  it.each([
    ['without a ledger', { result: { count: 0 } }],
    ['without a result', { text: TEXT }],
  ])('should not count as read after an answer %s', async (_name, answer) => {
    const { job } = await sync(SyncMode.RECENT, {
      answers: { Ledgers: jsonAnswer({ error: [], ...answer }) },
    });

    expect(job).toMatchObject({ state: 'FAILED', part: 'LEDGER' });
    expect(progress()).toEqual([
      expect.objectContaining({ reachedBackTo: null, finishedAt: null }),
    ]);

    const next = await sync(SyncMode.RECENT);
    expect(next.windows).toEqual([whole, whole, whole]);
    expect(stored()).toEqual(all);
  });

  it('should name its own permission if that is turned off during the sync', async () => {
    const { job } = await sync(SyncMode.ALL, {
      answers: {
        Ledgers: jsonAnswer({
          error: ['EGeneral:Permission denied'],
          text: TEXT,
        }),
      },
    });

    expect(job).toMatchObject({
      state: 'FAILED',
      savedTradeCount: 1,
      message:
        'The sync of the ledger failed. The provided API key cannot read your ledger. Turn on this permission: "Query ledger entries". See "Exchange key permissions" in the README.',
    });
  });

  it('should not be saved once the job is marked as failed', async () => {
    const { job } = await sync(SyncMode.ALL, {
      answers: {
        Ledgers: async () => {
          Object.assign(tables.jobs[0], {
            state: 'FAILED',
            message: 'Stopped',
          });
          return jsonAnswer({
            error: [],
            result: { ledger: { 'L-1': krakenLedgerRow(1700000000) } },
          })();
        },
      },
    });

    expect(job).toMatchObject({ state: 'FAILED', message: 'Stopped' });
    expect(stored()).toEqual([]);
  });
});
