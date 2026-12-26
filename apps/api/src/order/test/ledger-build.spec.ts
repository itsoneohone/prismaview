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
import { buildFromLedger } from '@order/ledger-build';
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
const now = '2024-03-01T12:00:00.000Z';
const early = new Date('2024-01-06T00:00:00Z').getTime() / 1000;
const inRange = new Date('2024-01-16T00:00:00Z').getTime() / 1000;
const range = [
  new Date('2024-01-15T00:00:00Z'),
  new Date('2024-01-20T00:00:00Z'),
];

type Fields = Record<string, unknown>;

/** The rows of one event. Each is [coin, amount, fee, other fields] */
const event = (
  refid: string,
  type: string,
  ...rows: [string, string, string?, Fields?][]
) =>
  Object.fromEntries(
    rows.map(([asset, amount, fee = '0', others], i) => [
      `${refid}-${i + 1}`,
      krakenLedgerRow(inRange + i, {
        refid,
        type,
        asset,
        amount,
        fee,
        ...others,
      }),
    ]),
  );

// The real services and the real Kraken client, on a faked network and with tables in memory
describe('The trades and transfers built from the ledger', () => {
  let tables: ReturnType<typeof syncTables>;
  let service: OrderSyncJobService;
  let logSpies: jest.SpyInstance[];
  // Must not be in the log: the amounts and words of Kraken in the ledger of any sync of the test
  let privateTexts: Set<string>;

  beforeEach(() => {
    jest.useFakeTimers({
      now: new Date(now),
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
    });
    logSpies = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    privateTexts = new Set();
    tables = syncTables();
    service = new OrderSyncJobService(
      tables.prisma,
      new OrderService(tables.prisma, cipher),
      { get: () => undefined } as unknown as ConfigService,
    );
  });
  afterEach(() => {
    const log = logSpies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
    for (const text of privateTexts) {
      expect(log).not.toContain(text);
    }
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const sync = async (
    ledger: Record<string, ReturnType<typeof krakenLedgerRow>>,
    {
      trades = {},
      orders = {},
      syncMode = SyncMode.ALL,
      keyId = 7,
      canReadLedger = true,
      pageSize,
    }: {
      trades?: Record<string, ReturnType<typeof krakenTrade>>;
      orders?: Parameters<typeof krakenAccount>[0];
      syncMode?: SyncMode;
      keyId?: number;
      canReadLedger?: boolean;
      pageSize?: number;
    } = {},
  ) => {
    for (const { amount, asset, type, subtype } of Object.values(ledger)) {
      // Not those that are part of common words or ids
      [amount, asset, subtype, type === 'trade' ? '' : `"${type}"`]
        .filter((text) => text.length > 3)
        .forEach((text) => privateTexts.add(text));
    }
    const client = new KrakenExchange({
      userId,
      accessKeyId: keyId,
      exchange: ExchangeNameEnum.KRAKEN,
      key: 'the-exchange-key',
      secret: SECRET,
    });
    fakeNetwork(client.exchange, {
      ...krakenMarketAnswers,
      GetApiKeyInfo: jsonAnswer(
        krakenKeyInfo([
          'query-closed-trades',
          ...(canReadLedger ? ['query-ledger'] : []),
        ]),
      ),
      ClosedOrders: krakenAccount(orders),
      ...krakenTradesAccount(trades),
      Ledgers: krakenLedgerAccount(ledger, pageSize),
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
    return service.getJob(userId, String(jobId));
  };

  const amountOf = (value: any) => value?.toFixed() ?? null;
  const trades = () =>
    tables.trades.map((t) => ({
      id: t.tradeId,
      source: t.source,
      side: t.side,
      symbol: t.symbol,
      price: amountOf(t.price),
      amount: amountOf(t.amount),
      cost: amountOf(t.cost),
      fee: amountOf(t.fee),
      feeCurrency: t.feeCurrency,
    }));
  /** Kraken's id of the row => [kind, coin, amount, fee] */
  const transfers = () =>
    Object.fromEntries(
      tables.transfers.map((t) => [
        t.transferId,
        [t.kind, t.currency, amountOf(t.amount), amountOf(t.fee)],
      ]),
    );
  const row = (ledgerId: string) =>
    tables.ledger.find((entry) => entry.ledgerId === ledgerId);
  const unbuilt = () =>
    tables.ledger
      .filter(({ isBuilt }) => !isBuilt)
      .map(({ ledgerId }) => ledgerId);
  const deleteTrades = () => {
    tables.trades.length = 0;
    tables.ledger.forEach((entry) => (entry.builtTradeId = null));
  };
  const warnings = () =>
    (Logger.prototype.warn as jest.Mock).mock.calls.flat() as string[];

  /** What the last build said */
  const buildLog = () =>
    (Logger.prototype.log as jest.Mock).mock.calls
      .flat()
      .filter((line) => line.includes('ledger rows built'))
      .at(-1);

  const kfee = (refid: string): Record<string, any> => ({
    [`${refid}-KFEE`]: krakenLedgerRow(inRange + 9, {
      refid,
      type: 'trade',
      asset: 'KFEE',
      amount: '0',
      fee: '12.34',
    }),
  });
  // What Kraken lists as T-1 with a fee of 0.05 USD
  const halves = event(
    'T-1',
    'trade',
    ['XXBT', '0.5000000000'],
    ['ZUSD', '-50.0000', '0.0700'],
  );
  const listed = { 'T-1': krakenTrade('O-1', inRange) };
  const built = {
    id: 'T-1',
    source: 'TRADES',
    side: 'BUY',
    symbol: 'BTC/USD',
    price: '100',
    amount: '0.5',
    cost: '50',
    fee: '0.07',
    feeCurrency: 'USD',
  };

  describe('from the rows of a trade', () => {
    it('should give the real fee to the trade that Kraken lists', async () => {
      await sync(halves, { trades: listed });

      expect(trades()).toEqual([built]);
      expect(tables.trades[0].orderId).toBe('O-1');
      expect(transfers()).toEqual({});
      for (const entry of tables.ledger) {
        expect(entry).toMatchObject({
          isBuilt: true,
          builtTradeId: tables.trades[0].id,
          builtTransferId: null,
        });
      }
    });

    it('should give it a fee in KFEE, which has a row of its own', async () => {
      const free = event('T-1', 'trade', ['XXBT', '0.5'], ['ZUSD', '-50']);

      await sync({ ...free, ...kfee('T-1') }, { trades: listed });

      expect(trades()).toEqual([
        { ...built, fee: '12.34', feeCurrency: 'KFEE' },
      ]);
      expect(unbuilt()).toEqual([]);
    });

    it('should keep the fee that Kraken lists if the ledger has fees in two coins', async () => {
      await sync({ ...halves, ...kfee('T-1') }, { trades: listed });

      expect(trades()).toEqual([{ ...built, fee: '0.05' }]);
      expect(unbuilt()).toEqual([]);
      expect(warnings()).toEqual([
        expect.stringMatching(
          /^The fee of ledger rows #\d+, #\d+, #\d+ is not used/,
        ),
      ]);
    });

    it('should store no fee for a trade known only from the ledger with fees in two coins', async () => {
      await sync({ ...halves, ...kfee('T-1') });

      expect(trades()).toEqual([
        { ...built, source: 'LEDGER', fee: null, feeCurrency: null },
      ]);
      expect(warnings()).toHaveLength(1);

      // Then there is no fee of the ledger to keep
      await sync({}, { trades: listed });
      expect(trades()).toEqual([{ ...built, fee: '0.05' }]);
    });

    it('should store a fee of zero if no row has one', async () => {
      await sync(
        event('T-1', 'trade', ['XXBT', '0.5'], ['ZUSD', '-50', '0.0000']),
        { trades: listed },
      );

      expect(trades()).toEqual([{ ...built, fee: '0', feeCurrency: null }]);
    });

    it('should correct the fee by a KFEE row that comes with a later sync', async () => {
      const free = event('T-1', 'trade', ['XXBT', '0.5'], ['ZUSD', '-50']);
      await sync(free, { trades: listed });
      await sync({ ...free, ...kfee('T-1') }, { trades: listed });

      expect(trades()).toEqual([
        { ...built, fee: '12.34', feeCurrency: 'KFEE' },
      ]);
      expect(row('T-1-KFEE').builtTradeId).toBe(tables.trades[0].id);
    });

    it('should go back to the fee that Kraken lists if a later row has one in another coin', async () => {
      await sync(halves, { trades: listed });
      expect(trades()[0].fee).toBe('0.07');

      await sync({ ...halves, ...kfee('T-1') }, { trades: listed });

      expect(trades()).toEqual([{ ...built, fee: '0.05' }]);
    });
  });

  describe('from a trade so small that one side is 0', () => {
    const dust = {
      'T-1': krakenTrade('O-1', inRange, {
        type: 'sell',
        vol: '0.00000001',
        cost: '0.000001',
      }),
    };
    const sold = (fee: string) =>
      event('T-1', 'trade', ['XXBT', '-0.00000001'], ['ZUSD', '0.0000', fee]);

    it.each([
      ['no fee', sold('0'), '0', null],
      ['a fee in KFEE', { ...sold('0'), ...kfee('T-1') }, '12.34', 'KFEE'],
      ['a fee in the row of 0', sold('0.0001'), '0.0001', 'USD'],
    ])(
      'should give the fee of the ledger to the trade that Kraken lists, with %s',
      async (_name, ledger, fee, feeCurrency) => {
        await sync(ledger, { trades: dust });

        expect(trades()).toMatchObject([
          { id: 'T-1', source: 'TRADES', side: 'SELL', fee, feeCurrency },
        ]);
        expect(transfers()).toEqual({});
        for (const entry of tables.ledger) {
          expect(entry).toMatchObject({
            isBuilt: true,
            builtTradeId: tables.trades[0].id,
          });
        }
      },
    );

    it('should make a transfer of each row if Kraken does not list it, and move them to the trade once it does', async () => {
      await sync(sold('0'));

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({
        'T-1-1': ['OTHER', 'BTC', '-0.00000001', '0'],
        'T-1-2': ['OTHER', 'USD', '0', '0'],
      });
      expect(unbuilt()).toEqual([]);

      await sync(sold('0'), { trades: dust });

      expect(trades()).toMatchObject([{ id: 'T-1', source: 'TRADES' }]);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toEqual([]);
    });

    it('should make a trade once the row of the other side comes after one of 0', async () => {
      const { 'T-1-1': bought, 'T-1-2': paid } = halves;
      const zero = { ...paid, amount: '0', fee: '0.0700' };
      await sync({ 'T-1-1': bought, 'T-1-ZERO': zero });
      expect(Object.keys(transfers()).sort()).toEqual(['T-1-1', 'T-1-ZERO']);

      await sync({ 'T-1-2': { ...paid, fee: '0' } });

      expect(trades()).toEqual([{ ...built, source: 'LEDGER' }]);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toEqual([]);
    });

    it('should wait if there is only one coin', async () => {
      const { 'T-1-2': zero } = sold('0');
      await sync({ 'T-1-2': zero }, { trades: dust });

      expect(trades()).toMatchObject([{ fee: '0.05', feeCurrency: 'USD' }]);
      expect(unbuilt()).toEqual(['T-1-2']);
    });
  });

  describe('for an event that Kraken does not list as a trade', () => {
    it.each([
      ['trade', ['trade', 'trade']],
      ['spend and receive', ['spend', 'receive']],
      ['adjustment', ['adjustment', 'adjustment']],
      ['conversion', ['conversion', 'conversion']],
    ])(
      'should make a trade of a group of %s',
      async (_name, [spend, receive]) => {
        const time = inRange - 5;
        await sync(
          event(
            'R-1',
            '',
            ['ZEUR', '-30.0000', '1.5000', { type: spend, time }],
            ['XXBT', '0.4', '0', { type: receive }],
          ),
        );

        expect(trades()).toEqual([
          {
            id: 'R-1',
            source: 'LEDGER',
            side: 'BUY',
            symbol: 'BTC/EUR',
            price: '75',
            amount: '0.4',
            cost: '30',
            fee: '1.5',
            feeCurrency: 'EUR',
          },
        ]);
        expect(tables.trades[0]).toMatchObject({
          userId,
          exchange: 'KRAKEN',
          accessKeyId: 7,
          datetime: new Date((inRange - 5) * 1000),
        });
        expect(transfers()).toEqual({});
        expect(unbuilt()).toEqual([]);
      },
    );

    it('should add up amounts of 36 digits exactly', async () => {
      await sync(
        event(
          'R-1',
          'trade',
          ['XXBT', '123456789012345678.123456789012345678'],
          ['XXBT', '100000000000000000.000000000000000001'],
          ['ZUSD', '-223456789012345678.123456789012345679'],
        ),
      );

      expect(trades()).toMatchObject([
        {
          price: '1',
          amount: '223456789012345678.123456789012345679',
          cost: '223456789012345678.123456789012345679',
        },
      ]);
    });

    it('should make a transfer of each row if both sides are one coin', async () => {
      await sync({
        ...event('SAME', 'trade', ['ETH2.S', '-1.5'], ['XETH', '1.5']),
        ...event('LESS', 'trade', ['ETH2.S', '-1.5'], ['XETH', '1.4']),
      });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({
        'SAME-1': ['INTERNAL', 'ETH', '-1.5', '0'],
        'SAME-2': ['INTERNAL', 'ETH', '1.5', '0'],
        'LESS-1': ['OTHER', 'ETH', '-1.5', '0'],
        'LESS-2': ['OTHER', 'ETH', '1.4', '0'],
      });
    });

    it.each<[string, [string, string, string?][]]>([
      [
        'more than two coins',
        [
          ['XXBT', '1'],
          ['XETH', '1'],
          ['ZUSD', '-9'],
        ],
      ],
      [
        'a price that is too large',
        [
          ['XXBT', '0.000000000000000001'],
          ['ZUSD', '-9'],
        ],
      ],
      [
        'a price that is too small',
        [
          ['XXBT', '900000000000000000'],
          ['ZUSD', '-0.01'],
        ],
      ],
      [
        'a sum that is too large',
        [
          ['XXBT', '900000000000000000'],
          ['XXBT', '900000000000000000'],
          ['ZUSD', '-900000000000000000'],
        ],
      ],
    ])('should make a transfer of each row for %s', async (_name, rows) => {
      await sync(event('R-1', 'trade', ...rows));

      expect(trades()).toEqual([]);
      expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
        rows.map(() => 'OTHER'),
      );
      expect(unbuilt()).toEqual([]);
      expect(warnings()).toEqual([
        expect.stringMatching(/^Ledger rows (#\d+(, )?)+ cannot be stored/),
      ]);
    });

    it('should let the rest of a trade wait for the other side, while the sync ends as DONE', async () => {
      const { 'T-1-1': first, 'T-1-2': second } = halves;

      const job = await sync({ 'T-1-1': first, ...kfee('T-1') });
      expect(job).toMatchObject({ state: 'DONE', notSaved: [] });
      expect(unbuilt()).toHaveLength(2);
      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({});
      expect(warnings()).toEqual([]);

      await sync({ 'T-1-2': second });
      expect(unbuilt()).toEqual([]);
      expect(trades()).toMatchObject([{ id: 'T-1', source: 'LEDGER' }]);
    });

    it('should make a transfer of a row of a trade without a refid', async () => {
      await sync({
        'L-1': { ...halves['T-1-1'], refid: '' },
      });

      expect(transfers()).toEqual({ 'L-1': ['OTHER', 'BTC', '0.5', '0'] });
    });
  });

  describe('from a row on its own', () => {
    it.each([
      ['deposit', '', 'DEPOSIT'],
      ['withdrawal', '', 'WITHDRAWAL'],
      ['staking', '', 'REWARD'],
      ['reward', '', 'REWARD'],
      ['dividend', '', 'REWARD'],
      ['credit', '', 'REWARD'],
      ['transfer', 'airdrop', 'REWARD'],
      ['trade', 'airdrop', 'REWARD'],
      ['transfer', 'spottostaking', 'INTERNAL'],
      ['transfer', 'stakingfromspot', 'INTERNAL'],
      ['transfer', 'stakingtospot', 'INTERNAL'],
      ['transfer', 'spotfromstaking', 'INTERNAL'],
      ['transfer', 'autoallocation', 'INTERNAL'],
      ['transfer', 'migration', 'INTERNAL'],
      ['margin', '', 'OTHER'],
      ['rollover', '', 'OTHER'],
      ['settled', '', 'OTHER'],
      ['transfer', '', 'OTHER'],
      ['transfer', 'words nobody knows', 'OTHER'],
      ['constructor', 'words nobody knows', 'OTHER'],
      ['', '', 'OTHER'],
    ])(
      'should make of "%s" "%s" a transfer %s',
      async (type, subtype, kind) => {
        const ledger = event('R-1', type, [
          'XXBT',
          '-0.123456789012345678',
          '0.01',
          // Kraken could add a field like this one day
          { subtype, address: 'an-address' },
        ]);

        const job = await sync(ledger);

        expect(job).toMatchObject({ state: 'DONE', notSaved: [] });
        expect(trades()).toEqual([]);
        expect(tables.transfers).toEqual([
          {
            id: row('R-1-1').builtTransferId,
            userId,
            exchange: 'KRAKEN',
            accessKeyId: 7,
            transferId: 'R-1-1',
            kind,
            datetime: new Date(inRange * 1000),
            currency: 'BTC',
            exchangeCurrency: 'XXBT',
            amount: expect.anything(),
            fee: expect.anything(),
            rawData: row('R-1-1').rawData,
          },
        ]);
        expect(transfers()).toEqual({
          'R-1-1': [kind, 'BTC', '-0.123456789012345678', '0.01'],
        });
        expect(JSON.stringify(tables.transfers)).not.toContain('address');
        expect(row('R-1-1')).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
        });
      },
    );

    it('should keep each row of a dust sweep as it is, with the refid that they share', async () => {
      const subtype = 'dustsweeping';
      await sync({
        ...event(
          'DUST',
          'spend',
          ['XETH', '-0.001', '0', { subtype }],
          ['XXDG', '-0.2', '0', { subtype }],
        ),
        'DUST-3': krakenLedgerRow(inRange, {
          refid: 'DUST',
          type: 'receive',
          subtype,
          asset: 'XXBT',
          amount: '0.00001',
          fee: '0.0000003',
        }),
      });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({
        'DUST-1': ['OTHER', 'ETH', '-0.001', '0'],
        'DUST-2': ['OTHER', 'DOGE', '-0.2', '0'],
        'DUST-3': ['OTHER', 'BTC', '0.00001', '0.0000003'],
      });
      expect(tables.transfers.map(({ rawData }) => rawData.refid)).toEqual(
        Array(3).fill('DUST'),
      );
      expect(unbuilt()).toEqual([]);
    });

    it('should leave a row unbuilt if the name of its coin is too long, and build the others', async () => {
      const long = 'X'.repeat(33);
      const ledger = {
        ...event('LONG', 'deposit', [long, '1.2345']),
        ...event('R-1', 'deposit', ['ZUSD', '9.8765']),
        ...event('PAIR', 'trade', [long, '1.2345'], ['ZUSD', '-9.8765']),
      };

      expect(await sync(ledger)).toMatchObject({ state: 'DONE' });

      expect(unbuilt().sort()).toEqual(['LONG-1', 'PAIR-1']);
      expect(Object.keys(transfers()).sort()).toEqual(['PAIR-2', 'R-1-1']);
      expect(warnings()).toContain(
        `Ledger row "#${row('LONG-1').id}" stays unbuilt: the name of its coin is too long`,
      );
      const before = JSON.stringify([tables.transfers, tables.ledger]);
      await sync(ledger);
      expect(JSON.stringify([tables.transfers, tables.ledger])).toBe(before);
    });
  });

  describe('from a delisting', () => {
    const others = { subtype: 'delistingconversion' };
    const chain = (rate: number) =>
      event(
        'GONE',
        'transfer',
        ['MATIC04.S', '-200', '0', others],
        ['MATIC', '200', '0', others],
        ['MATIC', '-200', '0', others],
        ['POL', String(200 * rate), '0', others],
        ['POL', String(-200 * rate), '0', others],
        ['POL.B', String(200 * rate), '0', others],
      );

    it('should move the coins if as much came in as went out', async () => {
      await sync(chain(1));

      expect(trades()).toEqual([]);
      expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
        Array(6).fill('INTERNAL'),
      );
      expect(unbuilt()).toEqual([]);
    });

    it('should make a trade otherwise', async () => {
      await sync(chain(0.25));

      expect(transfers()).toEqual({});
      expect(trades()).toMatchObject([
        { source: 'LEDGER', amount: '50', cost: '200', price: '4' },
      ]);
      const [{ base, quote }] = tables.trades;
      expect([base, quote]).toEqual([
        row('GONE-6').currency,
        row('GONE-1').currency,
      ]);
      expect(unbuilt()).toEqual([]);
    });

    it('should compare the amounts exactly', async () => {
      await sync(
        event(
          'GONE',
          'transfer',
          ['XETH', '-123456789012345678.000000000000000001', '0', others],
          ['XXBT', '123456789012345678.000000000000000002', '0', others],
        ),
      );

      expect(tables.transfers).toEqual([]);
      expect(tables.trades).toHaveLength(1);
    });

    it('should wait for the other side', async () => {
      await sync(event('GONE', 'transfer', ['XETH', '-1', '0', others]));

      expect(unbuilt()).toEqual(['GONE-1']);
    });

    it('should also wait for it if the rows of a coin add up to 0', async () => {
      const { 'GONE-1': a, 'GONE-2': b, 'GONE-3': c } = chain(0.25);
      await sync({ 'GONE-1': a, 'GONE-2': b, 'GONE-3': c });

      expect(unbuilt()).toHaveLength(3);
    });

    it('should make a late row a transfer like the others', async () => {
      const { 'GONE-1': a, 'GONE-2': b, ...rest } = chain(1);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      await sync(rest);

      expect(trades()).toEqual([]);
      expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
        Array(6).fill('INTERNAL'),
      );
    });

    it('should make one trade of all rows if the first ones alone looked like a move', async () => {
      const { 'GONE-1': a, 'GONE-2': b, ...rest } = chain(0.25);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      expect(transfers()).toMatchObject({
        'GONE-1': ['INTERNAL', 'MATIC', '-200', '0'],
        'GONE-2': ['INTERNAL', 'MATIC', '200', '0'],
      });

      await sync(rest);

      expect(transfers()).toEqual({});
      expect(trades()).toMatchObject([
        { id: 'GONE', source: 'LEDGER', amount: '50', cost: '200', price: '4' },
      ]);
      expect(tables.ledger).toHaveLength(6);
      for (const entry of tables.ledger) {
        expect(entry).toMatchObject({
          isBuilt: true,
          builtTradeId: tables.trades[0].id,
          builtTransferId: null,
        });
      }
    });

    it.each([1, 0.25])(
      'should make the same of rows that come one by one as of all at once, at the rate %s',
      async (rate) => {
        for (const [id, entry] of Object.entries(chain(rate))) {
          await sync({ [id]: entry });
        }
        const oneByOne = [trades(), transfers()];
        expect(unbuilt()).toEqual([]);

        [tables.trades, tables.transfers, tables.ledger].forEach(
          (rows) => (rows.length = 0),
        );
        await sync(chain(rate));

        expect(oneByOne).toEqual([trades(), transfers()]);
      },
    );

    it('should link each row to one transfer if the event stays a move', async () => {
      const { 'GONE-1': a, 'GONE-2': b, ...rest } = chain(1);
      await sync({ 'GONE-1': a, 'GONE-2': b });

      await sync(rest);

      expect(tables.transfers).toHaveLength(6);
      for (const { id, transferId } of tables.transfers) {
        expect(row(transferId)).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
          builtTransferId: id,
        });
      }
    });

    it('should make transfers of all rows if the first ones alone looked like a trade', async () => {
      const { 'GONE-1': a, 'GONE-2': b, 'GONE-3': c, 'GONE-4': pol } = chain(1);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
        Array(2).fill('INTERNAL'),
      );

      await sync({ 'GONE-3': c, 'GONE-4': { ...pol, amount: '120' } });
      expect(transfers()).toEqual({});
      expect(trades()).toMatchObject([{ amount: '120', cost: '200' }]);

      await sync({ 'GONE-5': { ...pol, amount: '80' } });
      expect(trades()).toEqual([]);
      expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
        Array(5).fill('INTERNAL'),
      );
      expect(unbuilt()).toEqual([]);
    });

    it('should let all rows wait if a late one leaves the event incomplete', async () => {
      const { 'GONE-1': a, 'GONE-2': b, 'GONE-3': c, ...rest } = chain(1);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      expect(buildLog()).toMatch(/: 2 ledger rows built, 0 left for later$/);

      await sync({ 'GONE-3': c });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({});
      expect(unbuilt().sort()).toEqual(['GONE-1', 'GONE-2', 'GONE-3']);
      for (const entry of tables.ledger) {
        expect(entry.builtTransferId).toBeNull();
      }
      expect(buildLog()).toMatch(/: 0 ledger rows built, 3 left for later$/);

      await sync(rest);
      expect(tables.transfers).toHaveLength(6);
      expect(buildLog()).toMatch(/: 6 ledger rows built, 0 left for later$/);
    });

    it('should count only the rows that were not built yet', async () => {
      const { 'GONE-1': a, 'GONE-2': b, ...rest } = chain(0.25);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      await sync(rest);

      expect(trades()).toHaveLength(1);
      expect(buildLog()).toMatch(/: 4 ledger rows built, 0 left for later$/);
    });

    it('should make no trade of an event of which a transfer was deleted', async () => {
      const { 'GONE-1': a, 'GONE-2': b, ...rest } = chain(0.25);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      const deleted = tables.transfers.findIndex(
        ({ transferId }) => transferId === 'GONE-2',
      );
      tables.transfers.splice(deleted, 1);
      row('GONE-2').builtTransferId = null;

      await sync({ 'GONE-1': a, 'GONE-2': b, ...rest });

      // Without the deleted row, the amounts of a trade would be wrong
      expect(trades()).toEqual([]);
      expect(Object.keys(transfers()).sort()).toEqual([
        'GONE-1',
        'GONE-3',
        'GONE-4',
        'GONE-5',
        'GONE-6',
      ]);
      expect(unbuilt()).toEqual([]);
    });

    it('should keep a deleted transfer out also if the event has to wait in between', async () => {
      const { 'GONE-1': a, 'GONE-2': b, 'GONE-3': c, ...rest } = chain(0.25);
      await sync({ 'GONE-1': a, 'GONE-2': b });
      tables.transfers.splice(
        tables.transfers.findIndex(({ transferId }) => transferId === 'GONE-2'),
        1,
      );
      row('GONE-2').builtTransferId = null;

      await sync({ 'GONE-3': c });
      expect(transfers()).toEqual({});
      expect(unbuilt().sort()).toEqual(['GONE-1', 'GONE-3']);

      await sync(rest);
      expect(trades()).toEqual([]);
      expect(Object.keys(transfers()).sort()).toEqual([
        'GONE-1',
        'GONE-3',
        'GONE-4',
        'GONE-5',
        'GONE-6',
      ]);
      expect(unbuilt()).toEqual([]);
    });
  });

  describe('from a delisting of which both rows of one move were deleted', () => {
    it('should make transfers of the others, also if they had to wait in between', async () => {
      const ids = ['GONE-1', 'GONE-2'];
      const rows = event(
        'GONE',
        'transfer',
        ...(
          [
            ['MATIC04.S', '-200'],
            ['MATIC', '200'],
            ['MATIC', '-200'],
            ['POL', '200'],
            ['POL', '-200'],
            ['POL.B', '200'],
          ] as const
        ).map(([asset, amount]): [string, string, string, Fields] => [
          asset,
          amount,
          '0',
          { subtype: 'delistingconversion' },
        ]),
      );
      const { 'GONE-5': late, 'GONE-6': last, ...first } = rows;
      await sync(first);
      const kept = tables.transfers.filter(
        ({ transferId }) => !ids.includes(transferId),
      );
      tables.transfers.splice(0, Infinity, ...kept);
      ids.forEach((id) => (row(id).builtTransferId = null));

      await sync({ 'GONE-5': late });
      expect(transfers()).toEqual({});

      await sync({ 'GONE-6': last });
      expect(trades()).toEqual([]);
      expect(Object.keys(transfers()).sort()).toEqual([
        'GONE-3',
        'GONE-4',
        'GONE-5',
        'GONE-6',
      ]);
      expect(unbuilt()).toEqual([]);
    });
  });

  describe('with trades on margin', () => {
    it('should make transfers of what a position costs, and no trade', async () => {
      const margin = {
        'T-1': krakenTrade('O-1', inRange, { margin: '10.0' }),
      };
      const ledger = {
        ...event('T-1', 'margin', ['ZUSD', '0', '0.02']),
        ...event('P-1', 'rollover', ['ZUSD', '0', '0.03']),
        ...event('P-2', 'settled', ['ZUSD', '-7']),
      };

      for (let i = 0; i < 2; i += 1) {
        expect(await sync(ledger, { trades: margin })).toMatchObject({
          marginTradeCount: 1,
          savedTradeCount: 0,
          skippedTradeCount: 0,
        });
      }

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({
        'T-1-1': ['OTHER', 'USD', '0', '0.02'],
        'P-1-1': ['OTHER', 'USD', '0', '0.03'],
        'P-2-1': ['OTHER', 'USD', '-7', '0'],
      });
    });

    it('should follow the rule of a trade for `trade` rows, and count the one on margin at every read', async () => {
      const margin = {
        'T-1': krakenTrade('O-1', inRange, { margin: '10.0' }),
      };

      for (let i = 0; i < 2; i += 1) {
        expect(await sync(halves, { trades: margin })).toMatchObject({
          marginTradeCount: 1,
          savedTradeCount: 0,
          skippedTradeCount: 0,
        });
        expect(trades()).toEqual([{ ...built, source: 'LEDGER' }]);
      }
    });
  });

  describe('over several syncs', () => {
    it('should store a trade once with the fee of the ledger if the ledger has it first', async () => {
      await sync(halves);
      expect(trades()).toEqual([{ ...built, source: 'LEDGER' }]);
      const [{ id }] = tables.trades;

      const job = await sync(halves, { trades: listed, keyId: 8 });

      expect(job).toMatchObject({ savedTradeCount: 1, skippedTradeCount: 0 });
      expect(trades()).toEqual([built]);
      expect(tables.trades[0]).toMatchObject({ id, orderId: 'O-1' });
      expect(transfers()).toEqual({});

      // As if it had come from there at once
      expect(await sync(halves, { trades: listed })).toMatchObject({
        savedTradeCount: 0,
        skippedTradeCount: 1,
      });
    });

    it('should give the side, the price and the pair of the list to a sale that the ledger had first', async () => {
      const sale = event('T-1', 'trade', ['XXBT', '-0.5'], ['ZUSD', '50', '1']);
      await sync(sale);
      expect(trades()).toMatchObject([{ symbol: 'USD/BTC', side: 'BUY' }]);

      await sync(sale, {
        trades: { 'T-1': krakenTrade('O-1', inRange, { type: 'sell' }) },
      });

      expect(trades()).toEqual([
        { ...built, side: 'SELL', fee: '1', feeCurrency: 'USD' },
      ]);
    });

    it('should move the rows to a listed trade that they had been stored as transfers for', async () => {
      const three = event(
        'T-1',
        'trade',
        ['XXBT', '0.5'],
        ['XETH', '0.1'],
        ['ZUSD', '-50', '0.07'],
      );
      await sync(three);
      expect(tables.transfers).toHaveLength(3);

      await sync(three, { trades: listed });

      expect(trades()).toEqual([built]);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toEqual([]);
    });

    it.each(['margin', 'rollover', 'settled'])(
      'should keep the transfer of a "%s" row with the refid of a trade whose other rows are moved',
      async (type) => {
        const ledger = {
          ...event(
            'T-1',
            'trade',
            ['XXBT', '0.5'],
            ['XETH', '0.1'],
            ['ZUSD', '-50', '0.07'],
          ),
          'T-1-OWN': krakenLedgerRow(inRange, {
            refid: 'T-1',
            type,
            amount: '0',
            fee: '0.02',
          }),
        };
        await sync(ledger);
        expect(tables.transfers).toHaveLength(4);
        const { builtTransferId } = row('T-1-OWN');

        await sync(ledger, { trades: listed });

        // The fee of the row is no part of that of the trade
        expect(trades()).toEqual([built]);
        expect(transfers()).toEqual({
          'T-1-OWN': ['OTHER', 'USD', '0', '0.02'],
        });
        // The same transfer, not a new one
        expect(tables.transfers[0].id).toBe(builtTransferId);
        expect(row('T-1-OWN')).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
          builtTransferId,
        });
        expect(unbuilt()).toEqual([]);
      },
    );

    it('should leave a trade of the ledger alone if the listed one cannot be read', async () => {
      await sync(halves);

      const job = await sync(halves, {
        trades: { 'T-1': krakenTrade('O-1', inRange, { price: '#5.0' }) },
      });

      expect(job).toMatchObject({
        state: 'DONE',
        savedTradeCount: 0,
        skippedTradeCount: 0,
        notSaved: [{ tradeId: 'T-1', reason: 'its price cannot be read' }],
      });
      expect(trades()).toEqual([{ ...built, source: 'LEDGER' }]);
    });

    it('should still fetch by id a trade that is known only from the ledger', async () => {
      const ledger = Object.fromEntries(
        Object.entries(halves).map(([id, entry], i) => [
          id,
          { ...entry, time: early + i },
        ]),
      );
      await sync(ledger);

      const job = await sync(ledger, {
        syncMode: SyncMode.RANGE,
        trades: { 'T-1': krakenTrade('O-1', early) },
        orders: {
          'O-1': { opentm: early - 9, closetm: inRange, trades: ['T-1'] },
        },
      });

      expect(job).toMatchObject({ state: 'DONE', savedTradeCount: 1 });
      expect(trades()).toEqual([built]);
    });

    it('should find the rows of one event on two pages', async () => {
      const job = await sync(
        {
          ...halves,
          ...kfee('T-2'),
          ...event('T-2', 'trade', ['XXBT', '1'], ['ZUSD', '-9']),
        },
        { trades: listed, pageSize: 1 },
      );

      expect(job).toMatchObject({ state: 'DONE', savedLedgerCount: 5 });
      expect(trades()).toMatchObject([
        built,
        { id: 'T-2', source: 'LEDGER', fee: '12.34' },
      ]);
      expect(unbuilt()).toEqual([]);
    });

    it('should change nothing if they are built again, also by a second key', async () => {
      const ledger = {
        ...halves,
        ...event('R-1', 'deposit', ['ZUSD', '9']),
        ...event('HALF', 'trade', ['ZUSD', '9']),
      };
      await sync(ledger, { trades: listed });
      const state = () =>
        JSON.stringify([tables.trades, tables.transfers, tables.ledger]);
      const before = state();

      for (const keyId of [7, 8]) {
        await sync(ledger, { trades: listed, keyId });
        expect(state()).toEqual(before);
      }
    });

    it('should not bring back what was deleted, also not by a late row', async () => {
      const ledger = { ...halves, ...event('R-1', 'deposit', ['ZUSD', '9']) };
      await sync(ledger);
      deleteTrades();
      tables.transfers.length = 0;
      row('R-1-1').builtTransferId = null;

      await sync({ ...ledger, ...kfee('T-1') });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toEqual([]);

      // Nor by one that alone does not fit the trade
      await sync({ 'T-1-3': { ...halves['T-1-1'], asset: 'XETH' } });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toEqual([]);
    });

    it('should give the real fee to a deleted trade that the list brings back', async () => {
      await sync(halves, { trades: listed });
      deleteTrades();

      await sync(halves, { trades: listed });

      expect(trades()).toEqual([built]);
    });

    it('should correct the amounts of a trade of the ledger by a late row', async () => {
      await sync(halves);
      await sync({
        ...halves,
        'T-1-3': krakenLedgerRow(inRange, {
          refid: 'T-1',
          type: 'trade',
          asset: 'XXBT',
          amount: '0.3',
          fee: '0',
        }),
      });

      expect(trades()).toEqual([
        { ...built, source: 'LEDGER', amount: '0.8', price: '62.5' },
      ]);
    });

    it('should make a transfer of each row if a late one does not fit the trade', async () => {
      await sync(halves);
      await sync({
        ...halves,
        'T-1-3': krakenLedgerRow(inRange, {
          refid: 'T-1',
          type: 'trade',
          asset: 'XETH',
          amount: '0.3',
          fee: '0',
        }),
      });

      expect(trades()).toEqual([]);
      expect(transfers()).toEqual({
        'T-1-1': ['OTHER', 'BTC', '0.5', '0'],
        'T-1-2': ['OTHER', 'USD', '-50', '0.07'],
        'T-1-3': ['OTHER', 'ETH', '0.3', '0'],
      });
      expect(unbuilt()).toEqual([]);
      expect(warnings()).toHaveLength(1);
    });

    it('should keep a listed trade, without its rows, while a late row leaves them incomplete', async () => {
      await sync(halves, { trades: listed });
      expect(trades()).toEqual([built]);
      const [{ id }] = tables.trades;
      const back = { ...halves['T-1-1'], amount: '-0.5' };

      await sync({ 'T-1-3': back }, { trades: listed });

      // With the fee of the list, as before any row came
      expect(trades()).toEqual([{ ...built, fee: '0.05' }]);
      expect(tables.trades[0].id).toBe(id);
      expect(transfers()).toEqual({});
      expect(unbuilt()).toHaveLength(3);
      expect(row('T-1-1').builtTradeId).toBeNull();

      await sync({ 'T-1-4': halves['T-1-1'] }, { trades: listed });

      expect(trades()).toEqual([built]);
      expect(tables.trades[0].id).toBe(id);
      for (const entry of tables.ledger) {
        expect(entry).toMatchObject({ isBuilt: true, builtTradeId: id });
      }
    });

    it.each(['margin', 'rollover', 'settled', 'deposit', 'reward'])(
      'should leave the transfer of a "%s" row alone if the event with its refid is built again',
      async (type) => {
        const own = krakenLedgerRow(inRange, {
          refid: 'T-1',
          type,
          amount: '0',
          fee: '0.02',
        });
        await sync({ ...halves, 'T-1-OWN': own });
        const { builtTransferId } = row('T-1-OWN');
        expect(trades()).toEqual([{ ...built, source: 'LEDGER' }]);

        await sync({ 'T-1-3': { ...halves['T-1-1'], asset: 'XETH' } });

        expect(trades()).toEqual([]);
        expect(Object.keys(transfers()).sort()).toEqual([
          'T-1-1',
          'T-1-2',
          'T-1-3',
          'T-1-OWN',
        ]);
        expect(row('T-1-OWN')).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
          builtTransferId,
        });
        expect(tables.transfers.map(({ id }) => id)).toContain(builtTransferId);
      },
    );

    it('should give the trade the same key, whichever of two keys read a row first', async () => {
      const [first, second] = Object.entries(halves).map(([id, entry]) => ({
        [id]: entry,
      }));
      await sync(first, { keyId: 7 });
      await sync(second, { keyId: 8 });
      const { accessKeyId } = tables.trades[0];

      [tables.trades, tables.ledger].forEach((rows) => (rows.length = 0));
      await sync(second, { keyId: 8 });
      await sync(first, { keyId: 7 });

      expect(tables.trades).toHaveLength(1);
      expect(tables.trades[0].accessKeyId).toBe(accessKeyId);
    });

    it('should build rows that are left also for a key that may not read the ledger', async () => {
      await sync({ 'T-1-1': halves['T-1-1'] });
      tables.ledger.push({
        ...tables.ledger[0],
        id: 1000,
        ledgerId: 'LEFT',
        accessKeyId: null,
        type: 'reward',
      });

      const job = await sync({}, { canReadLedger: false, keyId: 8 });

      expect(job).toMatchObject({
        state: 'DONE',
        part: null,
        // The orders and the trades: a batch of the build is no page
        pagesRead: 2,
        message: expect.stringMatching(/^The ledger was left out/),
      });
      expect(transfers()).toEqual({ LEFT: ['REWARD', 'BTC', '0.5', '0'] });
      expect(unbuilt()).toEqual(['T-1-1']);
    });

    it('should not touch the rows of another user or exchange', async () => {
      const entry = {
        refid: 'T-1',
        type: 'trade',
        isBuilt: false,
      };
      tables.ledger.push(
        { ...entry, id: 1000, userId: userId + 1, exchange: 'KRAKEN' },
        { ...entry, id: 1001, userId, exchange: 'BINANCE' },
      );
      tables.trades.push(
        { id: 1, tradeId: 'T-1', userId: userId + 1, exchange: 'KRAKEN' },
        { id: 2, tradeId: 'T-1', userId, exchange: 'BINANCE' },
      );

      await sync(halves);

      expect(tables.ledger.filter(({ isBuilt }) => !isBuilt)).toHaveLength(2);
      expect(tables.trades).toHaveLength(3);
      expect(tables.trades[0].fee).toBeUndefined();
    });
  });

  describe('in whatever order and syncs the rows of an event come', () => {
    const delisted = { subtype: 'delistingconversion' };
    const delisting = (...pol: string[]) =>
      event(
        'GONE',
        'transfer',
        ['MATIC04.S', '-200', '0', delisted],
        ['MATIC', '200', '0', delisted],
        ['MATIC', '-200', '0', delisted],
        ...pol.map((amount): [string, string, string, Fields] => [
          'POL',
          amount,
          '0',
          delisted,
        ]),
      );
    const zero = event(
      'T-1',
      'trade',
      ['XXBT', '0.5'],
      ['ZUSD', '0', '0.07'],
      ['ZUSD', '-50'],
    );
    // For a while its rows can add up to one coin that came in and none that went out
    const undone = event(
      'T-1',
      'trade',
      ['XXBT', '0.5', '0.001'],
      ['XXBT', '-0.5'],
      ['XXBT', '0.5'],
      ['ZUSD', '-50'],
    );
    const purchase = {
      ...event(
        'T-1',
        'trade',
        ['XXBT', '0.3'],
        ['XXBT', '0.2'],
        ['ZUSD', '-50'],
      ),
      ...kfee('T-1'),
    };
    const inKfee = { fee: '12.34', feeCurrency: 'KFEE' };
    const inBtc = { fee: '0.001', feeCurrency: 'BTC' };
    const ofLedger = { ...built, source: 'LEDGER' };

    const orders = <T>(items: T[]): T[][] =>
      items.length === 0
        ? [[]]
        : items.flatMap((item) =>
            orders(items.filter((other) => other !== item)).map((rest) => [
              item,
              ...rest,
            ]),
          );
    /** All that is stored for the event, without our own ids */
    const stored = () =>
      JSON.stringify([
        trades(),
        tables.trades.map(({ datetime, accessKeyId }) => [
          datetime,
          accessKeyId,
        ]),
        Object.entries(transfers()).sort(([a], [b]) => (a < b ? -1 : 1)),
        tables.ledger
          .map((entry) => [
            entry.ledgerId,
            entry.isBuilt,
            tables.trades.find(({ id }) => id === entry.builtTradeId)?.tradeId,
            tables.transfers.find(({ id }) => id === entry.builtTransferId)
              ?.transferId,
          ])
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      ]);
    const everything = () =>
      JSON.stringify([tables.trades, tables.transfers, tables.ledger]);

    it.each<
      [
        string,
        Parameters<typeof sync>[0],
        Parameters<typeof sync>[1],
        { trades?: object[]; kinds?: string[]; left?: string[] },
      ]
    >([
      [
        'a delisting at 1:1',
        delisting('120', '80'),
        {},
        { kinds: Array(5).fill('INTERNAL') },
      ],
      [
        'a delisting at another rate',
        delisting('30', '20'),
        {},
        { trades: [{ source: 'LEDGER', amount: '50', cost: '200' }] },
      ],
      ['a purchase', purchase, {}, { trades: [{ ...ofLedger, ...inKfee }] }],
      [
        'a purchase that Kraken lists',
        purchase,
        { trades: listed },
        { trades: [{ ...built, ...inKfee }] },
      ],
      [
        'a move between two forms of a coin',
        event(
          'SAME',
          'trade',
          ['ETH2.S', '-1.5'],
          ['XETH', '1.2'],
          ['XETH', '0.3'],
        ),
        {},
        { kinds: Array(3).fill('INTERNAL') },
      ],
      ['one with a row of 0', zero, {}, { trades: [ofLedger] }],
      [
        'one with a row of 0 that Kraken lists',
        zero,
        { trades: listed },
        { trades: [built] },
      ],
      [
        'one with a side of 0 only',
        {
          ...event('T-1', 'trade', ['XXBT', '-0.00000001'], ['ZUSD', '0']),
          ...kfee('T-1'),
        },
        {},
        { kinds: Array(3).fill('OTHER') },
      ],
      [
        'one of three coins',
        event('R-1', 'trade', ['XXBT', '1'], ['XETH', '1'], ['ZUSD', '-9']),
        {},
        { kinds: Array(3).fill('OTHER') },
      ],
      [
        'one with a coin that does not fit',
        event(
          'R-1',
          'trade',
          ['XXBT', '1.1'],
          ['X'.repeat(33), '1.2'],
          ['ZUSD', '-9'],
        ),
        {},
        { kinds: Array(2).fill('OTHER'), left: ['R-1-2'] },
      ],
      [
        'one that is complete, then is not, then is again',
        undone,
        {},
        { trades: [{ ...ofLedger, ...inBtc }] },
      ],
      [
        'the same that Kraken lists',
        undone,
        { trades: listed },
        { trades: [{ ...built, ...inBtc }] },
      ],
    ])(
      'should make the same of the rows of %s',
      async (_name, ledger, account, expected) => {
        // As the list gives it, before the ledger is read
        await sync({}, account);
        const listedTrades = tables.trades.map((trade) => ({ ...trade }));
        await sync(ledger, account);
        expect(trades()).toMatchObject(expected.trades ?? []);
        expect(trades()).toHaveLength(expected.trades?.length ?? 0);
        expect(Object.values(transfers()).map(([kind]) => kind)).toEqual(
          expected.kinds ?? [],
        );
        expect(unbuilt()).toEqual(expected.left ?? []);

        const rows: Fields[] = tables.ledger.map((entry) => ({
          ...entry,
          isBuilt: false,
          builtTradeId: null,
          builtTransferId: null,
        }));
        rows.forEach((entry) => delete entry.id);
        tables.jobs[0].state = 'RUNNING';
        const empty = () => {
          tables.trades.splice(
            0,
            Infinity,
            ...listedTrades.map((trade) => ({ ...trade })),
          );
          tables.transfers.length = 0;
          tables.ledger.length = 0;
        };
        const build = async (added: Fields[]) => {
          await tables.ledgerEntry.createMany({ data: added });
          await buildFromLedger(tables.prisma, tables.jobs[0].id, {
            userId,
            exchange: ExchangeNameEnum.KRAKEN,
          });
          return stored();
        };

        const inOneBuild = new Map<string, string>();
        const wrongAtEnd: string[] = [];
        const wrongOnTheWay: string[] = [];
        for (const order of orders(rows)) {
          const states: string[] = [];
          empty();
          for (const entry of order) {
            states.push(await build([entry]));
          }
          const before = everything();
          await build([]);
          expect(everything()).toBe(before);

          for (const [i, state] of states.entries()) {
            const present = rows.filter((entry) =>
              order.slice(0, i + 1).includes(entry),
            );
            const ids = present.map(({ ledgerId }) => ledgerId).join();
            if (!inOneBuild.has(ids)) {
              empty();
              inOneBuild.set(ids, await build(present));
            }
            if (state !== inOneBuild.get(ids)) {
              (present.length === rows.length
                ? wrongAtEnd
                : wrongOnTheWay
              ).push(
                `${order.map(({ ledgerId }) => ledgerId)} after ${i + 1}: ${state}`,
              );
            }
          }
        }
        expect({
          atEnd: wrongAtEnd.length,
          onTheWay: wrongOnTheWay.length,
          examples: [...wrongAtEnd.slice(0, 1), ...wrongOnTheWay.slice(0, 1)],
        }).toEqual({ atEnd: 0, onTheWay: 0, examples: [] });
      },
      30_000,
    );
  });

  describe('in batches', () => {
    // 60 deposits and one side of a trade, which waits
    const many = {
      ...Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `L-${i}`,
          krakenLedgerRow(inRange - i, { refid: `R-${i}` }),
        ]),
      ),
      ...event('HALF', 'trade', ['ZUSD', '9']),
    };

    it('should pass a row that waits, and build all after it', async () => {
      await sync(many);

      expect(tables.transfers).toHaveLength(60);
      expect(unbuilt()).toEqual(['HALF-1']);
      const looks = tables.ledgerEntry.findMany.mock.calls.filter(
        ([{ take }]) => take,
      );
      expect(looks.length).toBe(2);
    });

    it('should pass more rows that wait than one batch holds, and build an event that lies in two batches once', async () => {
      const [first, last] = [inRange + 100, inRange - 100];
      const waiting = Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `L-${i}`,
          krakenLedgerRow(inRange - i, { refid: `R-${i}`, type: 'trade' }),
        ]),
      );
      const others = event(
        'WIDE',
        'trade',
        ['ZUSD', '-9', '0', { time: first }],
        ['X'.repeat(33), '9', '0', { time: last }],
      );
      const deposit = event('R', 'deposit', ['ZUSD', '9', '0', { time: last }]);

      const job = await sync({ ...waiting, ...others, ...deposit });

      expect(job).toMatchObject({ state: 'DONE' });
      expect(Object.keys(transfers()).sort()).toEqual(['R-1', 'WIDE-1']);
      expect(unbuilt()).toHaveLength(61);
      // Of the event, and of its row that does not fit, which the second batch meets again
      expect(new Set(warnings()).size).toBe(2);
    });

    /** Do something before the second batch of the build */
    const beforeSecondBatch = (act: () => void) => {
      const find = tables.ledgerEntry.findMany.getMockImplementation();
      let batches = 0;
      tables.ledgerEntry.findMany.mockImplementation((query) => {
        batches += query.take ? 1 : 0;
        if (query.take && batches === 2) {
          act();
        }
        return find(query);
      });
    };

    it('should be finished by the next sync if the build stops', async () => {
      beforeSecondBatch(() => {
        throw new Error('no connection');
      });

      expect(await sync(many)).toMatchObject({
        state: 'FAILED',
        part: 'LEDGER',
        savedLedgerCount: 61,
        message: 'The sync of the ledger failed. Internal server error',
      });
      const first = tables.transfers.map(({ id }) => id);
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThan(60);

      expect(await sync(many)).toMatchObject({ state: 'DONE' });
      expect(tables.transfers).toHaveLength(60);
      expect(
        tables.transfers.slice(0, first.length).map(({ id }) => id),
      ).toEqual(first);
      expect(unbuilt()).toEqual(['HALF-1']);
    });

    it('should save nothing more once the job is marked as failed', async () => {
      const transaction = tables.$transaction.getMockImplementation();
      let saved: number;
      tables.$transaction.mockImplementation(async (work, options) => {
        // After the first batch of the build
        if (saved === undefined && tables.transfers.length > 0) {
          saved = tables.transfers.length;
          Object.assign(tables.jobs[0], {
            state: 'FAILED',
            message: 'Stopped',
          });
        }
        return transaction(work, options);
      });

      const job = await sync(many);

      expect(job).toMatchObject({ state: 'FAILED', message: 'Stopped' });
      expect(saved).toBeLessThan(60);
      expect(tables.transfers).toHaveLength(saved);
    });
  });
});
