import { createRequire } from 'node:module';
import { HttpModule } from '@nestjs/axios';
import {
  ArgumentsHost,
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { BadSymbol } from 'ccxt';
import { PaginateDto } from '@shared/dto';
import { SEARCH_LIMIT } from '@shared/utils/search';
import { CreateOrderDto, UpdateOrderDto, OrderDtoMappers } from '@order/dto';
import { OrderService } from '@order/order.service';
import {
  createOrderDtoStubStatic,
  ccxtOrderStatic,
  orderStubs,
  orderStubStatic,
  updateOrderDtoStubStatic,
  updateOrderStubStatic,
  userId,
} from '@order/stubs';
import { syncTables } from '@order/stubs/sync-tables';
import { SYNC_OVERLAP_MS } from '@order/sync-periods';
import { PrismaService } from '@prismaModule/prisma.service';
import { PrismaClient } from '@/generated/prisma/client';
import { DeepMockProxy, mockDeep } from 'jest-mock-extended';
import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { BaseExchange, SyncMode } from '@lib/exchange/exchange.base';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { CallNotAllowedError } from '@lib/exchange/shared/guarded-client';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';
import {
  droppedAnswer,
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenAccount,
  krakenKeyInfo,
  krakenLedgerAccount,
  krakenMarketAnswers,
  krakenOrder,
  krakenOrdersPage,
  krakenTradesAccount,
  orderRows,
  syncSession,
  syncSessionOf,
} from '@lib/exchange/stubs';
import { CryptoExchange } from '@lib/exchange/types';
import { setupPipes } from '@/app/app.config';

// Replace only the sleep helper, so that the retries of a Kraken sync do not wait
jest.mock('@/shared/utils/time', () => ({
  ...jest.requireActual('@/shared/utils/time'),
  sleep: jest.fn().mockResolvedValue(undefined),
}));

// The cipher with the test key, whatever the environment holds
const secretCipher = new SecretCipherService({
  get: (name: string) =>
    name === ACCESS_KEY_ENCRYPTION_KEY
      ? TEST_ACCESS_KEY_ENCRYPTION_KEY
      : undefined,
} as unknown as ConfigService);

describe('OrderService', () => {
  let service: OrderService;
  // Type only the order delegate methods the tests use: deep-mocking the
  // whole PrismaClient type makes TypeScript hit a circular reference in
  // Prisma's groupBy types (jest-mock-extended >= 4.0.2).
  let prisma: {
    order: DeepMockProxy<
      Pick<
        PrismaClient['order'],
        'create' | 'update' | 'findMany' | 'findFirst' | 'count'
      >
    >;
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        OrderService,
        PrismaService,
        { provide: SecretCipherService, useValue: secretCipher },
      ],
      imports: [ConfigModule.forRoot(), HttpModule],
    })
      .overrideProvider(PrismaService)
      .useValue(mockDeep<PrismaClient>())
      .compile();

    service = module.get(OrderService);
    prisma = module.get(PrismaService);
  });

  it('bootstrap', () => {
    expect(service).toBeDefined();
  });

  describe('Create new order', () => {
    // Use the static stubs used for auto mocking the prisma service
    const createOrderDtoStub: CreateOrderDto = createOrderDtoStubStatic;
    const orderStub = orderStubStatic;

    beforeEach(() => {
      prisma.order.create.mockResolvedValue(orderStub as any);
    });

    describe('createOrder()', () => {
      it('call the prisma.order.create()', async () => {
        await service.createOrder(userId, createOrderDtoStub);
        expect(prisma.order.create).toHaveBeenCalled();
        expect(prisma.order.create).toHaveBeenCalledWith({
          data: OrderDtoMappers.toCreateOrderDbDto(userId, createOrderDtoStub),
        });
      });

      it('should create a new order', async () => {
        await expect(
          service.createOrder(userId, createOrderDtoStub),
        ).resolves.toEqual(orderStub);
      });
    });
  });

  describe('Update an order using its ID', () => {
    describe('updateOrderById()', () => {
      // Use the static stubs used for auto mocking the prisma service
      const createOrderDtoStub: CreateOrderDto = createOrderDtoStubStatic;
      const createdOrderStub = orderStubStatic;
      const updateOrderDtoStub: UpdateOrderDto = updateOrderDtoStubStatic;
      const updatedOrderStub = updateOrderStubStatic;
      let order;
      let getOrderByIdSpy;
      let toUpdateOrderDbDtoSpy;

      beforeEach(async () => {
        prisma.order.create.mockResolvedValue(createdOrderStub as any);
        prisma.order.update.mockResolvedValue(updatedOrderStub as any);

        getOrderByIdSpy = jest.spyOn(service, '_getOrderById');
        getOrderByIdSpy.mockResolvedValue(createdOrderStub);

        toUpdateOrderDbDtoSpy = jest.spyOn(
          OrderDtoMappers,
          'toUpdateOrderDbDto',
        );
        toUpdateOrderDbDtoSpy.mockImplementation(() => updateOrderDtoStub);

        order = await service.createOrder(userId, createOrderDtoStub);
      });

      afterEach(() => {
        getOrderByIdSpy.mockRestore();
        toUpdateOrderDbDtoSpy.mockRestore();
      });

      it('should call service._getOrderById()', async () => {
        await service.updateOrderById(userId, order.id, updateOrderDtoStub);

        expect(service._getOrderById).toHaveBeenCalled();
        expect(service._getOrderById).toHaveBeenCalledWith(userId, order.id);
      });

      it('should call toUpdateOrderDbDto()', async () => {
        await service.updateOrderById(userId, order.id, updateOrderDtoStub);

        expect(OrderDtoMappers.toUpdateOrderDbDto).toHaveBeenCalled();
        expect(OrderDtoMappers.toUpdateOrderDbDto).toHaveBeenCalledWith(
          updateOrderDtoStub,
          order,
        );
      });

      it('should call prisma.order.update()', async () => {
        await service.updateOrderById(userId, order.id, updateOrderDtoStub);

        expect(prisma.order.update).toHaveBeenCalled();
        expect(prisma.order.update).toHaveBeenCalledWith({
          where: { id: order.id, userId: userId },
          data: updateOrderDtoStub,
        });
      });

      it('should update an order', async () => {
        await expect(
          service.updateOrderById(userId, order.id, updateOrderDtoStub),
        ).resolves.toEqual(updatedOrderStub);
      });
    });
  });

  describe('getOrders()', () => {
    beforeEach(async () => {
      prisma.order.findMany.mockResolvedValue(orderStubs as any);
      prisma.order.count.mockResolvedValue(orderStubs.length);
    });

    it('should call prisma.order.findMany()', async () => {
      await service.getOrders(userId);

      const prismaFn = prisma.order.findMany;
      expect(prismaFn).toHaveBeenCalled();
      expect(prismaFn).toHaveBeenCalledWith({
        where: {
          userId: userId,
        },
        // By id too, as several orders can have the same time
        orderBy: [{ datetime: 'desc' }, { id: 'desc' }],
        take: SEARCH_LIMIT,
        skip: 0,
      });
    });

    it('should call prisma.orders.count()', async () => {
      await service.getOrders(userId);

      const prismaFn = prisma.order.count;
      expect(prismaFn).toHaveBeenCalled();
      expect(prismaFn).toHaveBeenCalledWith({
        where: {
          userId: userId,
        },
      });
    });

    it('should return the first page of the orders of the user when no PaginateDto is provided', async () => {
      await expect(service.getOrders(userId)).resolves.toStrictEqual({
        data: orderStubs,
        count: orderStubs.length,
        hasMore: false,
      });
    });

    it('should return all orders of the user when their orders are less than the pagination limit', async () => {
      const paginateDto: PaginateDto = {
        limit: SEARCH_LIMIT,
        offset: 0,
      };
      await expect(
        service.getOrders(userId, paginateDto),
      ).resolves.toStrictEqual({
        data: orderStubs,
        count: orderStubs.length,
        hasMore: false,
      });
    });

    it('should return the first orders of the user when their orders are more than the pagination limit', async () => {
      // Override the prisma.order.findMany() to return only the first order to test the pagination
      // with a single order per page
      prisma.order.findMany.mockResolvedValue(orderStubs.slice(0, 1) as any);
      const paginateDto: PaginateDto = {
        limit: 1,
        offset: 0,
      };

      await expect(
        service.getOrders(userId, paginateDto),
      ).resolves.toStrictEqual({
        data: orderStubs.slice(0, 1),
        count: orderStubs.length,
        hasMore: true,
      });
    });
  });

  describe('syncOrders()', () => {
    const plainSecret = 'the-exchange-secret';
    const accessKey = (secret: string): AccessKey => ({
      id: 7,
      name: 'my key',
      key: 'the-exchange-key',
      secret,
      exchange: ExchangeNameEnum.KRAKEN,
      isDeleted: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      userId,
    });
    const acceptKey = async (): Promise<KeyCheckResult> => ({
      status: 'accepted',
    });
    let createSpy: jest.SpyInstance;
    // The rows of the database, for the sync only
    let tables: ReturnType<typeof syncTables>;

    /** Start a sync, with a job in the tables. The function it gives reads and saves */
    const prepare = (
      key: AccessKey,
      syncMode: SyncMode,
      startDate?: Date,
      endDate?: Date,
    ) =>
      service.syncOrders(
        userId,
        key,
        syncMode,
        startDate,
        endDate,
        async (startedAt) => {
          // The one before has ended
          tables.jobs.forEach((job) => {
            job.state = 'DONE';
          });
          const { id } = await tables.orderSyncJob.create({
            data: { userId, accessKeyId: key.id, startedAt },
          });
          return id;
        },
      );

    /** Run a whole sync, and say what it did */
    const runSync = async (...args: Parameters<typeof prepare>) => {
      const before = tables.orders.length;
      const run = await prepare(...args);
      await run();
      const { savedCount, skippedCount, notSaved } = tables.jobs.at(-1);
      const stored = tables.orders.slice(before);
      expect(stored).toHaveLength(savedCount);
      return { stored, skippedCount, notSaved };
    };

    beforeEach(() => {
      tables = syncTables();
      service = new OrderService(tables.prisma, secretCipher);
      // No exchange is reached: the factory returns a stub client
      createSpy = jest.spyOn(ExchangeFactory, 'create').mockReturnValue({
        validateCredentials: acceptKey,
        withSyncSession: syncSessionOf(),
      } as unknown as CryptoExchange);
    });

    afterEach(() => {
      createSpy.mockRestore();
    });

    it('builds the exchange client with the decrypted secret', async () => {
      const stored = secretCipher.encrypt(plainSecret);

      await prepare(accessKey(stored), SyncMode.RECENT);

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          accessKeyId: 7,
          userId,
          key: 'the-exchange-key',
          secret: plainSecret,
        }),
      );
    });

    it.each([
      ['plain text', plainSecret],
      [
        'encrypted with another key',
        new SecretCipherService({
          get: () => Buffer.alloc(32, 9).toString('base64'),
        } as unknown as ConfigService).encrypt(plainSecret),
      ],
    ])(
      'answers with an HTTP error, without the stored value, when the secret is %s',
      async (_, stored) => {
        const error = await prepare(accessKey(stored), SyncMode.RECENT).then(
          () => undefined,
          (err: unknown) => err,
        );

        expect(error).toBeInstanceOf(HttpException);
        expect(
          JSON.stringify((error as HttpException).getResponse()),
        ).not.toContain(stored);
        expect(createSpy).not.toHaveBeenCalled();
      },
    );

    describe('date range', () => {
      const readPages = jest.fn(async function* () {});

      beforeEach(() => {
        readPages.mockClear();
        createSpy.mockReturnValue({
          validateCredentials: acceptKey,
          withSyncSession: syncSession(readPages),
        } as unknown as CryptoExchange);
      });
      const key = () => accessKey(secretCipher.encrypt(plainSecret));

      it.each([SyncMode.ALL, SyncMode.RECENT])(
        'reads the orders from the Unix epoch to the start of the job in a first %s sync',
        async (syncMode) => {
          await runSync(key(), syncMode);

          const end = tables.jobs[0].startedAt.getTime();
          expect(readPages.mock.calls).toEqual([['ORDERS', { start: 0, end }]]);
        },
      );

      it('hands the dates of a RANGE to the exchange class as they are', async () => {
        const dates = [
          new Date('2024-01-01T00:00:00.250Z'),
          new Date('2024-02-01T00:00:00.750Z'),
        ];

        await runSync(key(), SyncMode.RANGE, ...dates);

        // The rounding is for Kraken, so it is not done here
        const [start, end] = dates.map((date) => date.getTime());
        expect(readPages.mock.calls).toEqual([['ORDERS', { start, end }]]);
      });

      it('reads nothing for a RANGE wholly in the future', async () => {
        const inDays = (days: number) =>
          new Date(Date.now() + days * 24 * 60 * 60 * 1000);

        await runSync(key(), SyncMode.RANGE, inDays(1), inDays(2));

        expect(readPages).not.toHaveBeenCalled();
        expect(tables.progress).toEqual([]);
      });
    });

    // The real Kraken client on a faked network, which applies Kraken's rules for a period
    describe('the period of each mode', () => {
      const secret = Buffer.from(plainSecret).toString('base64');
      const now = '2024-03-01T12:00:00.250Z';
      // `now`, rounded up
      const nowSent = '1709294401';
      const seconds = (time: string) => new Date(time).getTime() / 1000;
      const sent = (start: string, end: string) => ({
        start,
        end,
        closetime: 'close',
      });
      // Each order of the account: when it was opened and closed
      type Account = Record<string, [string, string]>;

      beforeEach(() => {
        jest.useFakeTimers({
          now: new Date(now),
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      /**
       * Sync an account that has these orders. The rows stored by one sync are there in the next.
       *
       * @param options.answered How many requests for a page Kraken answers before the connection
       * fails; all of them if it is not given
       * @returns The orders saved, and the period of each page asked for
       */
      const sync = async (
        syncMode: SyncMode,
        {
          account = {},
          dates = [],
          pageSize,
          permissions,
          answered = Infinity,
          key = {},
        }: {
          account?: Account;
          dates?: string[];
          pageSize?: number;
          permissions?: string[];
          answered?: number;
          key?: Partial<AccessKey>;
        } = {},
      ) => {
        const client = new KrakenExchange({
          userId,
          accessKeyId: 7,
          exchange: ExchangeNameEnum.KRAKEN,
          key: 'the-exchange-key',
          secret,
        });
        const answer = krakenAccount(
          Object.fromEntries(
            Object.entries(account).map(([id, [opened, closed]]) => [
              id,
              { opentm: seconds(opened), closetm: seconds(closed) },
            ]),
          ),
          pageSize,
        );
        let pagesAnswered = -1; // The first request is the key check's
        const requests = fakeNetwork(client.exchange, {
          ...krakenMarketAnswers,
          ...krakenTradesAccount({}),
          Ledgers: krakenLedgerAccount({}),
          GetApiKeyInfo: jsonAnswer(krakenKeyInfo(permissions)),
          ClosedOrders: (params) => {
            pagesAnswered += 1;
            return pagesAnswered > answered
              ? Promise.reject(new TypeError('no connection'))
              : answer(params);
          },
        });
        createSpy.mockReturnValue(client);

        const [startDate, endDate] = dates.map((date) => new Date(date));
        const before = tables.orders.length;
        const run = await prepare(
          { ...accessKey(secretCipher.encrypt(secret)), ...key },
          syncMode,
          startDate,
          endDate,
        );
        const failure = await run().then(
          () => undefined,
          (error: Error) => error,
        );
        // It fails only if the test wants it to
        expect(failure === undefined).toBe(answered === Infinity);
        const [keyCheck, ...pages] = requests
          .filter((r) => r.endpoint === 'ClosedOrders')
          .map((r) => r.params);
        // The key check's own request asks for no window
        expect(keyCheck).toEqual({});
        return {
          saved: tables.orders
            .slice(before)
            .map(({ orderId }) => orderId as string)
            .sort(),
          skippedCount: tables.jobs.at(-1).skippedCount as number,
          periods: pages.map(({ start, end, closetime }) => ({
            start,
            end,
            closetime,
          })),
        };
      };
      /** The clock at the next sync */
      const later = (time: string) => jest.setSystemTime(new Date(time));

      it.each([
        ['without', ['query-closed-trades']],
        ['with', ['query-closed-trades', 'query-ledger']],
      ])(
        'should sync the orders of a key %s "Query ledger entries"',
        async (_name, permissions) => {
          const { saved } = await sync(SyncMode.ALL, {
            account: { A: ['2024-01-10T00:00:00Z', '2024-01-11T00:00:00Z'] },
            permissions,
          });

          expect(saved).toEqual(['A']);
        },
      );

      const range = ['2024-01-15T00:00:00.000Z', '2024-01-20T00:00:00.000Z'];
      const rangeSent = sent('1705276799', '1705708801');

      it.each([
        [SyncMode.ALL, sent('0', nowSent)],
        [SyncMode.RECENT, sent('0', nowSent)],
        [SyncMode.RANGE, rangeSent],
      ])(
        'should ask for the period of a first %s by close time, the same on every page',
        async (syncMode, period) => {
          const account: Account = {
            A: ['2024-01-10T00:00:00Z', '2024-01-16T00:00:00Z'],
            B: ['2024-01-16T00:00:00Z', '2024-01-17T00:00:00Z'],
            C: ['2024-01-15T00:00:00Z', '2024-01-18T00:00:00Z'],
          };
          const { saved, periods } = await sync(syncMode, {
            account,
            // Only RANGE needs the dates; the others ignore them
            dates: range,
            pageSize: 1,
          });

          expect(saved).toEqual(['A', 'B', 'C']);
          expect(periods).toEqual(Array(3).fill(period));
        },
      );

      describe('after an earlier sync', () => {
        const account: Account = {
          JANUARY: ['2024-01-01T00:00:00Z', '2024-01-10T00:00:00Z'],
          RANGE: ['2024-01-16T00:00:00Z', '2024-01-17T00:00:00Z'],
          FEBRUARY: ['2024-02-01T00:00:00Z', '2024-02-10T00:00:00Z'],
        };
        const nextDay = '2024-03-02T12:00:00.250Z';
        const nextDaySent = '1709380801';
        // 5 minutes before the sync at `now`, plus 1 ms, rounded down, minus 1
        const overlapSent = '1709294099';

        it('should read with RECENT only the time since, and a little before', async () => {
          expect(SYNC_OVERLAP_MS).toBe(300_000);
          await sync(SyncMode.ALL, { account });
          later(nextDay);

          const { saved, skippedCount, periods } = await sync(SyncMode.RECENT, {
            account: {
              ...account,
              // Opened before the last sync and closed after it
              'LONG-OPEN': ['2024-02-01T00:00:00Z', '2024-03-02T00:00:00Z'],
              // Closed before the last sync, but Kraken did not show it yet
              LATE: ['2024-02-01T00:00:00Z', '2024-03-01T11:59:00Z'],
              'NOT-SO-LATE': ['2024-02-01T00:00:00Z', '2024-03-01T11:54:00Z'],
            },
          });

          expect(periods).toEqual([sent(overlapSent, nextDaySent)]);
          expect(saved).toEqual(['LATE', 'LONG-OPEN']);
          expect(skippedCount).toBe(0);
        });

        it('should read everything again with ALL, and skip what is stored', async () => {
          await sync(SyncMode.ALL, { account });
          later(nextDay);

          const { saved, skippedCount, periods } = await sync(SyncMode.ALL, {
            account,
          });

          expect(periods).toEqual([sent('0', nextDaySent)]);
          expect(saved).toEqual([]);
          expect(skippedCount).toBe(3);
        });

        it('should read with RECENT what lies around a RANGE', async () => {
          const first = await sync(SyncMode.RANGE, { account, dates: range });
          expect(first.saved).toEqual(['RANGE']);

          const second = await sync(SyncMode.RECENT, { account });

          // The two gaps, the newest first; both share a second or two with the RANGE
          expect(second.periods).toEqual([
            sent('1705708799', nowSent),
            sent('0', '1705276800'),
          ]);
          expect(second.saved).toEqual(['FEBRUARY', 'JANUARY']);
          expect(second.skippedCount).toBe(0);

          later(nextDay);
          const third = await sync(SyncMode.RECENT, { account });
          expect(third.periods).toEqual([sent(overlapSent, nextDaySent)]);
        });

        it.each([SyncMode.ALL, SyncMode.RECENT, SyncMode.RANGE])(
          'should finish with RECENT an %s sync that stopped in the middle',
          async (syncMode) => {
            const first = await sync(syncMode, {
              account,
              dates: ['2024-01-05T00:00:00Z', '2024-02-20T00:00:00Z'],
              pageSize: 1,
              answered: 2,
            });
            // What it saved stays
            expect(first.saved).toEqual(['FEBRUARY', 'RANGE']);
            expect(tables.jobs[0]).toMatchObject({ part: 'ORDERS' });

            const second = await sync(SyncMode.RECENT, { account });

            expect(second.saved).toEqual(['JANUARY']);
            // It meets again only the order at whose time the first one stopped
            expect(second.skippedCount).toBe(1);
            expect(second.periods.at(-1)).toEqual(sent('0', '1705449601'));
          },
        );

        it('should not bring back with RECENT an order that the user deleted, but with ALL', async () => {
          await sync(SyncMode.RECENT, { account });
          tables.orders.splice(0, tables.orders.length);
          later(nextDay);

          expect((await sync(SyncMode.RECENT, { account })).saved).toEqual([]);
          expect((await sync(SyncMode.ALL, { account })).saved).toEqual([
            'FEBRUARY',
            'JANUARY',
            'RANGE',
          ]);
        });

        it('should not take the time after the start of a RANGE that ended in the future as covered', async () => {
          await sync(SyncMode.RANGE, {
            account,
            dates: ['1970-01-01T00:00:00Z', '2030-01-01T00:00:00Z'],
          });
          later(nextDay);

          const { periods, saved } = await sync(SyncMode.RECENT, {
            account: {
              ...account,
              NEW: ['2024-03-02T00:00:00Z', '2024-03-02T00:00:00Z'],
            },
          });

          expect(periods).toEqual([sent(overlapSent, nextDaySent)]);
          expect(saved).toEqual(['NEW']);
        });

        it('should not ask with RECENT for the time before Kraken existed, which it refuses', async () => {
          await sync(SyncMode.RANGE, {
            account,
            dates: ['2010-01-01T00:00:00Z', now],
          });
          later(nextDay);

          const { periods } = await sync(SyncMode.RECENT, { account });

          expect(periods).toEqual([sent(overlapSent, nextDaySent)]);
        });

        it('should read everything with RECENT if the orders have no progress, or that of another key', async () => {
          await sync(SyncMode.ALL, { account, key: { id: 8 } });

          const { periods, saved, skippedCount } = await sync(SyncMode.RECENT, {
            account,
          });

          expect(periods).toEqual([sent('0', nowSent)]);
          expect(saved).toEqual([]);
          expect(skippedCount).toBe(3);
        });

        it('should not look at the dates of the stored orders', async () => {
          tables.orders.push({
            userId,
            accessKeyId: 7,
            orderId: 'EDITED',
            exchange: ExchangeNameEnum.KRAKEN,
            datetime: new Date('2030-01-01T00:00:00.000Z'),
          });

          const { periods, saved } = await sync(SyncMode.RECENT, { account });

          expect(periods).toEqual([sent('0', nowSent)]);
          expect(saved).toHaveLength(3);
        });
      });

      it('should give with RANGE the orders closed from its first to its last second', async () => {
        const { saved } = await sync(SyncMode.RANGE, {
          dates: range,
          account: {
            'CLOSED-BEFORE': ['2024-01-14T00:00:00Z', '2024-01-14T23:59:59Z'],
            'AT-START': ['2024-01-14T00:00:00Z', '2024-01-15T00:00:00Z'],
            INSIDE: ['2024-01-16T00:00:00Z', '2024-01-17T00:00:00Z'],
            'OPENED-BEFORE': ['2024-01-01T00:00:00Z', '2024-01-17T00:00:00Z'],
            'AT-END': ['2024-01-19T00:00:00Z', '2024-01-20T00:00:00Z'],
            'CLOSED-AFTER': ['2024-01-19T00:00:00Z', '2024-01-20T00:00:01Z'],
          },
        });

        expect(saved).toEqual([
          'AT-END',
          'AT-START',
          'INSIDE',
          'OPENED-BEFORE',
        ]);
      });

      it.each([
        [
          'fractions of a second',
          ['2024-01-15T00:00:00.400Z', '2024-01-20T00:00:00.400Z'],
          sent('1705276799', '1705708801'),
        ],
        [
          'an end in the future, held at now',
          ['2024-01-15T00:00:00.000Z', '2030-01-01T00:00:00.000Z'],
          sent('1705276799', nowSent),
        ],
        [
          'a start equal to the end',
          ['2024-01-15T00:00:00.000Z', '2024-01-15T00:00:00.000Z'],
          sent('1705276799', '1705276801'),
        ],
      ])('should accept a RANGE with %s', async (_name, dates, period) => {
        const { periods } = await sync(SyncMode.RANGE, { dates });

        expect(periods).toEqual([period]);
      });

      it.each([
        ['no start', undefined, new Date(range[1])],
        ['no end', new Date(range[0]), undefined],
        ['a start after its end', new Date(range[1]), new Date(range[0])],
      ])('should refuse a RANGE with %s', async (_name, startDate, endDate) => {
        await expect(
          prepare(
            accessKey(secretCipher.encrypt(secret)),
            SyncMode.RANGE,
            startDate,
            endDate,
          ),
        ).rejects.toBeInstanceOf(BadRequestException);
      });
    });

    describe('key check', () => {
      const validateCredentials = jest.fn<Promise<KeyCheckResult>, []>();
      const fetchOrders = jest.fn();
      const withSyncSession = jest.fn(
        syncSession(async function* () {
          fetchOrders();
          yield orderRows([{ ...ccxtOrderStatic, id: 'A' }]);
        }),
      );

      beforeEach(() => {
        jest.clearAllMocks();
        validateCredentials.mockImplementation(acceptKey);
        createSpy.mockReturnValue({
          validateCredentials,
          withSyncSession,
        } as unknown as CryptoExchange);
      });

      const sync = async (
        syncMode = SyncMode.ALL,
        startDate?: Date,
        endDate?: Date,
      ) =>
        runSync(
          accessKey(secretCipher.encrypt(plainSecret)),
          syncMode,
          startDate,
          endDate,
        );

      it('should fetch and save the orders of an accepted key, after the check and with the same client', async () => {
        let checkEnded = false;
        validateCredentials.mockImplementation(async () => {
          await new Promise((resolve) => setImmediate(resolve));
          checkEnded = true;
          return { status: 'accepted' };
        });
        fetchOrders.mockImplementationOnce(() => expect(checkEnded).toBe(true));

        const { stored } = await sync();

        expect(stored.map(({ orderId }) => orderId)).toEqual(['A']);
        expect(fetchOrders).toHaveBeenCalledTimes(1);
        expect(createSpy).toHaveBeenCalledTimes(1);
        expect(validateCredentials).toHaveBeenCalledTimes(1);
      });

      it('should log the start, with the mode and the window, before the key check, and the accepted key after it', async () => {
        const events: string[] = [];
        jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation((line: string) => {
            events.push(line);
          });
        validateCredentials.mockImplementation(async () => {
          events.push('(key check)');
          return { status: 'accepted' };
        });

        await sync(
          SyncMode.RANGE,
          new Date('2026-11-01T00:00:00.000Z'),
          new Date('2026-12-01T00:00:00.000Z'),
        );

        expect(events.slice(0, 4)).toEqual([
          expect.stringMatching(
            /^\[START\] Sync user's "#\d+" orders from "KRAKEN", RANGE: 2026-11-01T00:00:00\.000Z to 2026-12-01T\d\d:\d\d:\d\d\.\d{3}Z$/,
          ),
          'Checking the key...',
          '(key check)',
          'Key accepted',
        ]);
      });

      it.each<[string, KeyCheckResult, new () => HttpException, string]>([
        [
          'a wrong key',
          { status: 'wrongKey' },
          ForbiddenException,
          'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
        ],
        [
          'a key that cannot read trades',
          { status: 'cannotReadTrades', permission: 'Query closed orders' },
          ForbiddenException,
          'The provided API key cannot read your trades. Turn on this permission: "Query closed orders". See "Exchange key permissions" in the README.',
        ],
        [
          'a key that can do more',
          { status: 'tooBroad', permissions: ['Query Funds', 'Withdraw'] },
          ForbiddenException,
          'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Query Funds", "Withdraw". See "Exchange key permissions" in the README.',
        ],
        [
          'an exchange that cannot be reached',
          { status: 'unreachable' },
          BadGatewayException,
          'Could not reach the exchange to check the key. Try again.',
        ],
      ])(
        'should refuse %s, and fetch and save nothing',
        async (_, result, errorClass, message) => {
          validateCredentials.mockResolvedValue(result);

          const error = await sync().catch((err) => err);

          expect(error).toBeInstanceOf(errorClass);
          expect(error.message).toBe(message);
          expect(withSyncSession).not.toHaveBeenCalled();
          expect(tables.orders).toEqual([]);
        },
      );

      it('should answer a bad date range before any call to the exchange', async () => {
        await expect(
          sync(SyncMode.RANGE, new Date('2024-02-01'), new Date('2024-01-01')),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(validateCredentials).not.toHaveBeenCalled();
        expect(withSyncSession).not.toHaveBeenCalled();
      });

      it.each([ExchangeNameEnum.BINANCE, ExchangeNameEnum.BITSTAMP])(
        'should not check a %s key, as its order sync is not built',
        async (exchange) => {
          createSpy.mockRestore();
          const checkSpy = jest
            .spyOn(BaseExchange.prototype, 'validateCredentials')
            .mockImplementation(acceptKey);

          const error = await prepare(
            { ...accessKey(secretCipher.encrypt(plainSecret)), exchange },
            SyncMode.ALL,
          ).catch((err) => err);
          const checks = checkSpy.mock.calls.length;
          checkSpy.mockRestore();

          // A plain Error, so the client gets the generic 500
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(HttpException);
          expect(checks).toBe(0);
          expect(tables.jobs).toEqual([]);
        },
      );
    });

    describe('a failed sync', () => {
      const secretText = 'text-of-the-exchange';
      // Requests are signed for real, which needs a base64 secret
      const secret = Buffer.from(plainSecret).toString('base64');
      let logSpies: jest.SpyInstance[];

      beforeEach(() => {
        logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
          (level) => jest.spyOn(Logger.prototype, level).mockReturnValue(),
        );
      });
      afterEach(() => {
        jest.restoreAllMocks();
      });

      const refuse = (error: string) =>
        jsonAnswer({ error: [error], text: secretText });
      const denied = refuse('EGeneral:Permission denied');
      const page = (cursor?: string) =>
        jsonAnswer(
          krakenOrdersPage(
            { [`O-${cursor}`]: 1700000000 },
            { cursor: { next: cursor } },
          ),
        );

      /**
       * Sync with a real Kraken client on a faked network. The key check is real too, and
       * accepts the key.
       *
       * @param pages The answers to the sync's own `ClosedOrders` requests
       * @returns The HTTP answer, as the app's own exception filter makes it from the error,
       * what was logged on the way, and how often the sync asked for a page
       */
      const sync = async (
        pages: FakeAnswer[],
        others: Record<string, FakeAnswer> = {},
      ) => {
        const client = new KrakenExchange({
          userId,
          accessKeyId: 7,
          exchange: ExchangeNameEnum.KRAKEN,
          key: 'the-exchange-key',
          secret,
        });
        const requests = fakeNetwork(client.exchange, {
          ...krakenMarketAnswers,
          ...krakenTradesAccount({}),
          Ledgers: krakenLedgerAccount({}),
          GetApiKeyInfo: jsonAnswer(krakenKeyInfo()),
          // The first one is for the key check
          ClosedOrders: [jsonAnswer(krakenOrdersPage({})), ...pages],
          ...others,
        });
        createSpy.mockReturnValue(client);

        const error = await prepare(
          accessKey(secretCipher.encrypt(secret)),
          SyncMode.ALL,
        )
          .then((run) => run())
          .then(
            () => {
              throw new Error('The sync did not fail');
            },
            (err: unknown) => err,
          );

        const useGlobalFilters = jest.fn();
        setupPipes({
          useGlobalPipes: jest.fn(),
          useGlobalFilters,
        } as unknown as NestExpressApplication);
        const [filter] = useGlobalFilters.mock.calls[0];
        const json = jest.fn();
        const status = jest.fn(() => ({ json }));
        filter.catch(error, {
          switchToHttp: () => ({ getResponse: () => ({ status }) }),
        } as unknown as ArgumentsHost);

        const logged = logSpies.flatMap((spy) => spy.mock.calls.flat());
        for (const entry of logged) {
          expect(typeof entry).toBe('string');
        }
        const log = logged.join('\n');
        // Whatever fails, these are never logged
        // Kraken's error code may be named (see `describeError`); its other text never
        expect(log).not.toMatch(/text-of-the-exchange/);
        expect(log).not.toContain(secret);
        expect(log).not.toContain(plainSecret);
        expect(status).toHaveBeenCalledTimes(1);
        return {
          answer: [...status.mock.calls[0], ...json.mock.calls[0]],
          log,
          pageRequests:
            requests.filter((r) => r.endpoint === 'ClosedOrders').length - 1,
          endpoints: requests.map(({ endpoint }) => endpoint),
        };
      };

      // The answers in full, so that any text added to them fails a test
      const wrongKey = [
        403,
        {
          statusCode: 403,
          error: 'Forbidden',
          message:
            'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
        },
      ];
      const cannotReadTrades = [
        403,
        {
          statusCode: 403,
          error: 'Forbidden',
          message:
            'The provided API key cannot read your trades. Turn on this permission: "Query closed orders & trades". See "Exchange key permissions" in the README.',
        },
      ];
      const unreachable = [
        502,
        {
          statusCode: 502,
          error: 'Bad Gateway',
          message: 'Could not reach the exchange to check the key. Try again.',
        },
      ];
      const rateLimited = [
        503,
        {
          statusCode: 503,
          error: 'Service Unavailable',
          message:
            'The exchange is refusing requests because too many were made. Wait a few minutes, then try again.',
        },
      ];
      const generic = [
        500,
        { statusCode: 500, message: 'Internal server error' },
      ];

      const rejects = (error: Error) => () => Promise.reject(error);
      // ccxt's own client, which refuses such a header before it connects
      const undici = createRequire(require.resolve('ccxt'))('undici');
      const keyThatCannotBeSent = () =>
        undici.request('https://exchange.invalid', {
          headers: { 'API-Key': `${secretText}\n` },
        });

      // With the number of times that the page is asked for: only a rate limit is retried
      it.each<[string, FakeAnswer, unknown[], string, number]>([
        [
          'an invalid key',
          refuse('EAPI:Invalid key'),
          wrongKey,
          'AuthenticationError',
          1,
        ],
        [
          'HTTP 401',
          jsonAnswer({ text: secretText }, 401),
          wrongKey,
          'AuthenticationError',
          1,
        ],
        [
          'a locked account',
          refuse('ETrade:User Locked'),
          wrongKey,
          'AccountSuspended',
          1,
        ],
        [
          'a key that cannot be sent',
          keyThatCannotBeSent,
          wrongKey,
          'InvalidArgumentError UND_ERR_INVALID_ARG',
          1,
        ],
        [
          'a denied permission',
          denied,
          cannotReadTrades,
          'PermissionDenied',
          1,
        ],
        [
          'a connection that fails',
          rejects(new TypeError(secretText)),
          unreachable,
          'NetworkError',
          1,
        ],
        [
          'a connection that drops in the answer',
          droppedAnswer(new TypeError(secretText)),
          unreachable,
          'NetworkError < TypeError',
          1,
        ],
        [
          'a timeout',
          rejects(new DOMException(secretText, 'AbortError')),
          unreachable,
          'RequestTimeout',
          1,
        ],
        [
          'an outage',
          refuse('EService:Unavailable'),
          unreachable,
          'ExchangeNotAvailable',
          1,
        ],
        [
          'HTTP 503',
          jsonAnswer({ text: secretText }, 503),
          unreachable,
          'ExchangeNotAvailable',
          1,
        ],
        [
          'maintenance',
          refuse('EService:Market in cancel_only mode'),
          unreachable,
          'OnMaintenance',
          1,
        ],
        [
          'an answer that is not JSON',
          async () => new Response(`<p>${secretText}</p>`),
          unreachable,
          'ExchangeNotAvailable',
          1,
        ],
        [
          'an invalid nonce',
          refuse('EAPI:Invalid nonce'),
          unreachable,
          'InvalidNonce',
          1,
        ],
        [
          'a rate limit that ccxt calls DDoSProtection',
          refuse('EAPI:Rate limit exceeded'),
          rateLimited,
          'DDoSProtection',
          3,
        ],
        [
          'a rate limit that ccxt calls RateLimitExceeded',
          refuse('EGlobal:Rate limit exceeded'),
          rateLimited,
          'RateLimitExceeded',
          3,
        ],
        [
          'HTTP 429',
          jsonAnswer({ text: secretText }, 429),
          rateLimited,
          'RateLimitExceeded',
          3,
        ],
        [
          'HTTP 429 with an answer that is not JSON',
          async () => new Response(`<p>${secretText}</p>`, { status: 429 }),
          rateLimited,
          'RateLimitExceeded',
          3,
        ],
        [
          'an error that nobody knows',
          refuse('EUnknown:Something'),
          generic,
          'ExchangeError',
          1,
        ],
      ])(
        'should answer %s in full, log its class and save only the page before it',
        async (_name, failure, expected, errorClass, attempts) => {
          const { answer, log, pageRequests } = await sync([
            page('c'),
            // More than may be asked for
            ...Array<FakeAnswer>(5).fill(failure),
          ]);

          expect(answer).toEqual(expected);
          // The class, and Kraken's error code where it has one (see `describeError`)
          expect(log.split('\n')).toContainEqual(
            expect.stringMatching(
              new RegExp(`^The order sync failed: ${errorClass}( "[^"]+")?$`),
            ),
          );
          expect(pageRequests).toBe(1 + attempts);
          expect(tables.orders.map(({ orderId }) => orderId)).toEqual(['O-c']);
        },
      );

      it.each<[string, FakeAnswer, unknown[]]>([
        [
          'a key that was widened',
          jsonAnswer(
            krakenKeyInfo(['query-closed-trades', 'earn-funds', 'add-funds']),
          ),
          [
            403,
            {
              statusCode: 403,
              error: 'Forbidden',
              message:
                'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Deposit", "Earn". See "Exchange key permissions" in the README.',
            },
          ],
        ],
        [
          'a key whose permissions Kraken does not list',
          jsonAnswer({ error: [], result: {} }),
          unreachable,
        ],
      ])(
        'should refuse %s before the sync, and fetch and save nothing',
        async (_name, keyInfo, expected) => {
          const { answer, endpoints } = await sync([page()], {
            GetApiKeyInfo: keyInfo,
          });

          expect(answer).toEqual(expected);
          // The two calls of the key check, and none of the sync
          expect(endpoints).toEqual(['ClosedOrders', 'GetApiKeyInfo']);
          expect(tables.orders).toEqual([]);
        },
      );

      it('should answer a failed load of the markets in the same way', async () => {
        const { answer, pageRequests } = await sync([], {
          Assets: refuse('EService:Unavailable'),
        });

        expect(answer).toEqual(unreachable);
        expect(pageRequests).toBe(0);
      });

      it('should answer a request that the app may not make with the generic 500', async () => {
        jest
          .spyOn(KrakenExchange.prototype, 'withSyncSession')
          .mockRejectedValue(
            new CallNotAllowedError('kraken', 'POST x', 'no reason'),
          );

        const { answer, log } = await sync([]);

        expect(answer).toEqual(generic);
        expect(log).toContain('The order sync failed: CallNotAllowedError');
      });

      describe('after the fetch', () => {
        // A database error can quote what it was to write, on several lines, also like a stack
        const text = 'cannot write\n    at price 1234.5678\nprivate-text';
        // Named, so that the stack in the log can be told from any other
        const databaseError = function failingQuery() {
          return new Error(text);
        };
        const knownError = function failingQuery() {
          return new PrismaClientKnownRequestError(text, {
            code: 'P2002',
            clientVersion: '0',
          });
        };
        it.each<[string, () => void, string]>([
          [
            'the search for stored orders',
            () => tables.order.findMany.mockRejectedValue(databaseError()),
            'Error',
          ],
          [
            'the insert',
            () => tables.order.createMany.mockRejectedValue(databaseError()),
            'Error',
          ],
          [
            'the insert, with an error that the filter would answer with a 400',
            () => tables.order.createMany.mockRejectedValue(knownError()),
            'PrismaClientKnownRequestError P2002',
          ],
          [
            'the mapper',
            () =>
              jest
                .spyOn(OrderDtoMappers, 'ccxtToCreateOrderDbDto')
                .mockImplementation(() => {
                  throw databaseError();
                }),
            'Error',
          ],
        ])(
          'should log the class, code and stack of a failure in %s, without its text, and answer the generic 500',
          async (_name, fail, kind) => {
            fail();

            const { answer, log } = await sync([page()]);

            expect(answer).toEqual(generic);
            // The stack of the error itself, not of the one that replaces it
            expect(log).toMatch(
              new RegExp(
                `^The order sync failed: ${kind}\\n +at failingQuery `,
                'm',
              ),
            );
            expect(log).not.toMatch(/cannot write|1234|private-text/);
          },
        );

        it('should log only the class of a ccxt error', async () => {
          tables.order.findMany.mockRejectedValue(new BadSymbol(secretText));

          const { answer, log } = await sync([page()]);

          expect(answer).toEqual(generic);
          expect(log).toContain('The order sync failed: BadSymbol');
        });
      });
    });

    describe('odd ccxt orders', () => {
      const noFeeOrder = { ...ccxtOrderStatic, id: 'NO-FEE', fee: undefined };
      const rejectedOrder = {
        ...ccxtOrderStatic,
        id: 'REJECTED',
        status: 'rejected',
      };
      const noStatusOrder = {
        ...ccxtOrderStatic,
        id: 'NO-STATUS',
        status: undefined,
      };

      beforeEach(() => {
        createSpy.mockReturnValue({
          validateCredentials: acceptKey,
          withSyncSession: syncSessionOf([
            noFeeOrder,
            rejectedOrder,
            noStatusOrder,
          ]),
        } as unknown as CryptoExchange);
      });

      it('saves an order without a fee and leaves out orders whose status has no match', async () => {
        const stored = secretCipher.encrypt(plainSecret);

        const response = await runSync(accessKey(stored), SyncMode.ALL);

        expect(response.stored.map((o) => o.orderId)).toEqual(['NO-FEE']);
        expect(response.stored[0].fee).toBeNull();
        expect(response.notSaved.map((o: any) => o.orderId)).toEqual([
          'REJECTED',
          'NO-STATUS',
        ]);
      });
    });

    describe('orders as Kraken reports them', () => {
      const secret = Buffer.from(plainSecret).toString('base64');
      let warnSpy: jest.SpyInstance;
      let logSpies: jest.SpyInstance[];

      beforeEach(() => {
        logSpies = (['log', 'warn', 'error', 'debug', 'verbose'] as const).map(
          (level) => jest.spyOn(Logger.prototype, level).mockReturnValue(),
        );
        warnSpy = logSpies[1];
      });
      afterEach(() => {
        jest.restoreAllMocks();
      });

      type RawOrder = Partial<
        ReturnType<typeof krakenOrder> & { limitprice: string }
      >;
      const rawOrder = (
        { descr, ...fields }: Omit<RawOrder, 'descr'> & { descr?: object } = {},
        order = krakenOrder(),
      ) => ({ ...order, ...fields, descr: { ...order.descr, ...descr } });
      const noFill = {
        status: 'canceled',
        vol_exec: '0.00000000',
        cost: '0.00000',
        fee: '0.00000',
        price: '0.00000',
        limitprice: '0.00000',
        misc: 'SENTINEL-MISC',
        trades: [],
      };
      const ofType = (ordertype: string, price = '0') => ({
        ordertype,
        price,
        order: `buy 1.00000000 XBTUSD @ ${ordertype}`,
      });

      /** Sync these orders of Kraken, with only the network faked, so that ccxt parses them */
      const sync = async (closed: Record<string, object>) => {
        const client = new KrakenExchange({
          userId,
          accessKeyId: 7,
          exchange: ExchangeNameEnum.KRAKEN,
          key: 'the-exchange-key',
          secret,
        });
        jest.spyOn(client, 'validateCredentials').mockImplementation(acceptKey);
        fakeNetwork(client.exchange, {
          ...krakenMarketAnswers,
          ...krakenTradesAccount({}),
          Ledgers: krakenLedgerAccount({}),
          ClosedOrders: jsonAnswer({ error: [], result: { closed } }),
        });
        createSpy.mockReturnValue(client);

        const response = await runSync(
          accessKey(secretCipher.encrypt(secret)),
          SyncMode.ALL,
        );
        const log = logSpies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
        // Nothing of an order but its id and the reason
        expect(log).not.toMatch(/SENTINEL|TAAAAA|XBTUSD|BTC\/USD|descr/);
        return {
          ...response,
          warnings: warnSpy.mock.calls.flat(),
        };
      };

      it('should store a cancelled limit order with no fill as filled 0, with its limit price', async () => {
        const { stored, warnings } = await sync({ 'O-1': rawOrder(noFill) });

        expect(stored).toEqual([
          expect.objectContaining({
            orderId: 'O-1',
            status: 'CANCELED',
            type: 'LIMIT',
            filled: 0,
            price: 100,
            cost: 0,
          }),
        ]);
        expect(Number(stored[0].fee)).toBe(0);
        expect(warnings).toEqual([]);
      });

      it('should keep the partial amount of a cancelled order, and a full fill as it is', async () => {
        const { stored, warnings } = await sync({
          PARTIAL: rawOrder({
            status: 'canceled',
            vol_exec: '0.40000000',
            cost: '40.00000',
          }),
          FULL: rawOrder(),
        });

        expect(
          stored.map(({ orderId, filled, price, cost }) => ({
            orderId,
            filled,
            price,
            cost,
          })),
        ).toEqual([
          { orderId: 'PARTIAL', filled: 0.4, price: 100, cost: 40 },
          { orderId: 'FULL', filled: 1, price: 100, cost: 100 },
        ]);
        expect(warnings).toEqual([]);
      });

      it.each([
        [
          'a cancelled market order with no fill',
          { ...noFill, descr: ofType('market') },
          'it has no price',
        ],
        [
          'a filled order of a pair with no known quote currency',
          { descr: { pair: 'SENTINELPAIR' } },
          'its symbol is not a base and a quote currency',
        ],
        [
          'a filled order of a pair whose split is in doubt',
          { descr: { pair: 'EOSPYUSD' } },
          'its symbol is not a base and a quote currency',
        ],
        [
          'a filled order that ccxt cannot parse',
          { descr: { price: '#5.0' } },
          'ccxt cannot parse it (SyntaxError)',
        ],
      ])(
        'should leave out %s, log it, and save the others',
        async (_name, order, reason) => {
          const { stored, warnings, skippedCount, notSaved } = await sync({
            FIRST: rawOrder(),
            MIDDLE: rawOrder(order),
            LAST: rawOrder(),
          });

          expect(stored.map((o) => o.orderId)).toEqual(['FIRST', 'LAST']);
          expect(warnings).toEqual([`Order "MIDDLE" is not saved: ${reason}`]);
          expect(skippedCount).toBe(0);
          expect(notSaved).toEqual([{ orderId: 'MIDDLE', reason }]);
        },
      );

      it('should leave out an order whose id does not fit, list it by a part of the id, and save the others', async () => {
        const { stored, warnings, notSaved } = await sync({
          FIRST: rawOrder(),
          ['X'.repeat(257)]: rawOrder(),
          LAST: rawOrder(),
        });

        const orderId = `${'X'.repeat(64)}...`;
        const reason = 'its id is too long';
        expect(stored.map((o) => o.orderId)).toEqual(['FIRST', 'LAST']);
        expect(notSaved).toEqual([{ orderId, reason }]);
        expect(warnings).toEqual([
          `Order "${orderId}" is not saved: ${reason}`,
        ]);
      });

      it('should store a filled order of a pair that Kraken no longer lists', async () => {
        const { stored, warnings } = await sync({
          DELISTED: rawOrder({ descr: { pair: 'EOSEUR' } }),
        });

        expect(stored).toEqual([
          expect.objectContaining({
            orderId: 'DELISTED',
            symbol: 'EOS/EUR',
            base: 'EOS',
            quote: 'EUR',
            currency: 'EUR',
            filled: 1,
            price: 100,
            cost: 100,
          }),
        ]);
        expect(warnings).toEqual([]);
      });

      it('should succeed and save nothing if no order can be mapped, and log them again in the next sync', async () => {
        const orders = {
          'O-1': rawOrder({ ...noFill, descr: ofType('market') }),
          'O-2': rawOrder({ ...noFill, descr: ofType('settle-position') }),
        };
        const expected = [
          'Order "O-1" is not saved: it has no price',
          'Order "O-2" is not saved: it has no price',
        ];

        const first = await sync(orders);
        expect(first.skippedCount).toBe(0);
        expect(first.notSaved).toEqual([
          { orderId: 'O-1', reason: 'it has no price' },
          { orderId: 'O-2', reason: 'it has no price' },
        ]);
        expect(first.stored).toEqual([]);
        expect(first.warnings).toEqual(expected);

        const second = await sync(orders);
        expect(second.warnings).toEqual([...expected, ...expected]);
        expect(second.notSaved).toEqual(first.notSaved);
      });

      it.each([
        ['trailing-stop', '+50.0000%'],
        ['trailing-stop', '+50.0'],
        ['iceberg', '100.0'],
        ['settle-position', '0'],
      ])(
        'should store a filled %s order (price %s) as MARKET, with the price it was filled at, and log it',
        async (ordertype, price) => {
          const { stored, warnings } = await sync({
            'O-1': rawOrder({
              descr: ofType(ordertype, price),
              price: '99.5',
              cost: '99.50000',
            }),
          });

          expect(stored).toEqual([
            expect.objectContaining({
              type: 'MARKET',
              filled: 1,
              price: 99.5,
              cost: 99.5,
            }),
          ]);
          expect(warnings).toEqual([
            `Order "O-1" is stored as MARKET: its type "${ordertype}" has no match`,
          ]);
        },
      );

      describe('whose price is an offset from the market', () => {
        const trailing = {
          'trailing-stop, absolute': ofType('trailing-stop', '+50.0'),
          'trailing-stop, in percent': ofType('trailing-stop', '+5.0000%'),
          'trailing-stop-limit, absolute': {
            ...ofType('trailing-stop-limit', '+50.0'),
            price2: '-1.0',
          },
          'trailing-stop-limit, in percent': {
            ...ofType('trailing-stop-limit', '+5.0000%'),
            price2: '-1.0000%',
          },
        };
        const each = Object.entries(trailing);
        const partFilled = {
          status: 'canceled',
          vol_exec: '0.40000000',
          cost: '39.80000',
        };

        it.each(each)(
          'should store a filled one with its average fill price (%s)',
          async (_name, descr) => {
            const { stored } = await sync({
              FULL: rawOrder({ descr, price: '99.5' }),
              PARTIAL: rawOrder({ ...partFilled, descr, price: '99.5' }),
              // Not the limit price either: it is not what the order was filled at
              LIMIT: rawOrder({ descr, price: '99.5', limitprice: '120.0' }),
            });

            expect(
              stored.map(({ orderId, filled, price, cost }) => ({
                orderId,
                filled,
                price,
                cost,
              })),
            ).toEqual([
              { orderId: 'FULL', filled: 1, price: 99.5, cost: 99.5 },
              { orderId: 'PARTIAL', filled: 0.4, price: 99.5, cost: 39.8 },
              { orderId: 'LIMIT', filled: 1, price: 99.5, cost: 99.5 },
            ]);
          },
        );

        it.each(each)(
          'should leave out and log a cancelled one with no fill (%s)',
          async (_name, descr) => {
            const { stored, warnings } = await sync({
              'O-1': rawOrder({ ...noFill, descr }),
              // A `limitprice` does not prove that a limit order was ever placed
              'O-2': rawOrder({ ...noFill, descr, limitprice: '120.0' }),
              LAST: rawOrder(),
            });

            expect(stored.map((o) => o.orderId)).toEqual(['LAST']);
            expect(warnings).toEqual([
              'Order "O-1" is not saved: it has no price',
              'Order "O-2" is not saved: it has no price',
            ]);
          },
        );

        it('should look at the limit price of a stop-loss-limit order, not at its trigger price', async () => {
          const type = ofType('stop-loss-limit', '+5.0');
          const { stored, warnings } = await sync({
            LIMIT: rawOrder({ ...noFill, descr: { ...type, price2: '90.0' } }),
            OFFSET: rawOrder({ ...noFill, descr: { ...type, price2: '-2.0' } }),
            FILLED: rawOrder({
              descr: { ...type, price2: '+2.0' },
              price: '99.5',
            }),
          });

          expect(stored.map(({ orderId, price }) => [orderId, price])).toEqual([
            ['LIMIT', 90],
            ['FILLED', 99.5],
          ]);
          expect(warnings).toEqual([
            'Order "OFFSET" is not saved: it has no price',
          ]);
        });
      });

      it('should store a limit order with its limit price, and a market order with its average fill price', async () => {
        const { stored, warnings } = await sync({
          LIMIT: rawOrder({ price: '99.5' }),
          MARKET: rawOrder({ descr: ofType('market'), price: '99.5' }),
        });

        expect(
          stored.map(({ orderId, type, filled, price, cost }) => ({
            orderId,
            type,
            filled,
            price,
            cost,
          })),
        ).toEqual([
          {
            orderId: 'LIMIT',
            type: 'LIMIT',
            filled: 1,
            price: 100,
            cost: 99.5,
          },
          {
            orderId: 'MARKET',
            type: 'MARKET',
            filled: 1,
            price: 99.5,
            cost: 99.5,
          },
        ]);
        expect(warnings).toEqual([]);
      });

      it('should not log the type of limit and market orders', async () => {
        const { stored, warnings } = await sync({
          LIMIT: rawOrder(),
          MARKET: rawOrder({ descr: ofType('market') }),
        });

        expect(stored.map((o) => o.type)).toEqual(['LIMIT', 'MARKET']);
        expect(warnings).toEqual([]);
      });
    });

    describe('the counts', () => {
      const ids = ['A', 'B', 'C', 'D'];
      const storedOrder = (orderId: string, owner: object = {}) =>
        tables.orders.push({
          userId,
          orderId,
          exchange: ExchangeNameEnum.KRAKEN,
          ...owner,
        });
      const sync = () =>
        runSync(accessKey(secretCipher.encrypt(plainSecret)), SyncMode.ALL);

      beforeEach(() => {
        createSpy.mockReturnValue({
          validateCredentials: acceptKey,
          withSyncSession: syncSessionOf(
            ids.map((id) => ({ ...ccxtOrderStatic, id })),
          ),
        } as unknown as CryptoExchange);
      });

      it('are only of the orders really saved, and take the duplicates as skipped', async () => {
        // "A" was already stored before the sync
        storedOrder('A');
        // "C" is stored by someone else between the check and the insert, which skips it
        const insert = tables.order.createMany.getMockImplementation();
        tables.order.createMany.mockImplementation((args) => {
          expect(args.data.map((o: any) => o.orderId)).toEqual(['B', 'C', 'D']);
          tables.orders.unshift(tables.orders.pop(), {
            userId,
            orderId: 'C',
            exchange: ExchangeNameEnum.KRAKEN,
          });
          return insert(args);
        });

        const run = await prepare(
          accessKey(secretCipher.encrypt(plainSecret)),
          SyncMode.ALL,
        );
        await run();

        expect(tables.jobs[0]).toMatchObject({
          savedCount: 2,
          skippedCount: 2,
          notSaved: [],
        });
        expect(tables.orders.map(({ orderId }) => orderId).sort()).toEqual(ids);
      });

      it("skip an order of the key's exchange or of none, and no other, and the new ones get that exchange", async () => {
        storedOrder('A');
        storedOrder('B', { exchange: null });
        storedOrder('C', { exchange: ExchangeNameEnum.BITSTAMP });
        storedOrder('D', { userId: userId + 1 });

        const { stored, skippedCount } = await sync();

        expect(skippedCount).toBe(2);
        expect(
          stored.map(({ orderId, accessKeyId, exchange }) => ({
            orderId,
            accessKeyId,
            exchange,
          })),
        ).toEqual(
          ['C', 'D'].map((orderId) => ({
            orderId,
            accessKeyId: 7,
            exchange: ExchangeNameEnum.KRAKEN,
          })),
        );
      });

      it('take an order once as skipped when a synced row and one entered by hand both hold its id', async () => {
        storedOrder('A');
        storedOrder('A', { exchange: null });

        const { stored, skippedCount } = await sync();

        expect(skippedCount).toBe(1);
        expect(stored).toHaveLength(3);
      });
    });
  });
});
