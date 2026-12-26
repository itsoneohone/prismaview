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
import { PrismaService } from '@prismaModule/prisma.service';
import { PrismaClient } from '@/generated/prisma/client';
import { DeepMockProxy, mockDeep } from 'jest-mock-extended';
import { defer, lastValueFrom, of, throwError } from 'rxjs';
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
  krakenMarketAnswers,
  krakenOrder,
  krakenOrdersPage,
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
        | 'create'
        | 'createMany'
        | 'createManyAndReturn'
        | 'update'
        | 'findMany'
        | 'findFirst'
        | 'count'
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
        orderBy: {
          createdAt: 'desc',
        },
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

    beforeEach(() => {
      prisma.order.findFirst.mockResolvedValue(null);
      // No exchange is reached: the factory returns a stub client
      createSpy = jest.spyOn(ExchangeFactory, 'create').mockReturnValue({
        validateCredentials: acceptKey,
        syncOrders: () => of([]),
      } as unknown as CryptoExchange);
    });

    afterEach(() => {
      createSpy.mockRestore();
    });

    it('builds the exchange client with the decrypted secret', async () => {
      const stored = secretCipher.encrypt(plainSecret);

      await service.syncOrders(userId, accessKey(stored), SyncMode.RECENT);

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
        const error = await service
          .syncOrders(userId, accessKey(stored), SyncMode.RECENT)
          .then(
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
      let exchangeSyncOrders: jest.Mock;

      beforeEach(() => {
        exchangeSyncOrders = jest.fn(() => of([]));
        createSpy.mockReturnValue({
          validateCredentials: acceptKey,
          syncOrders: exchangeSyncOrders,
        } as unknown as CryptoExchange);
      });

      it.each([SyncMode.ALL, SyncMode.RECENT])(
        'starts a %s sync with no stored orders at the Unix epoch',
        async (syncMode) => {
          const stored = secretCipher.encrypt(plainSecret);

          await service.syncOrders(userId, accessKey(stored), syncMode);

          expect(exchangeSyncOrders).toHaveBeenCalledTimes(1);
          const [startDate] = exchangeSyncOrders.mock.calls[0];
          expect(startDate).toBeInstanceOf(Date);
          expect(startDate.getTime()).toBe(0);
          expect(startDate.toISOString()).toBe('1970-01-01T00:00:00.000Z');
        },
      );

      it('hands the dates of a RANGE to the exchange class as they are', async () => {
        const dates = [
          new Date('2024-01-01T00:00:00.250Z'),
          new Date('2024-02-01T00:00:00.750Z'),
        ];

        await service.syncOrders(
          userId,
          accessKey(secretCipher.encrypt(plainSecret)),
          SyncMode.RANGE,
          ...dates,
        );

        // The rounding is for Kraken, so it is not done here
        expect(exchangeSyncOrders.mock.calls).toEqual([[...dates, undefined]]);
      });
    });

    // The real Kraken client on a faked network, which applies Kraken's rules for a period
    describe('the period of each mode', () => {
      const secret = Buffer.from(plainSecret).toString('base64');
      const now = '2024-03-01T12:00:00.250Z';
      // `now`, rounded up
      const nowSent = '1709294401';
      const seconds = (time: string) => new Date(time).getTime() / 1000;

      type StoredOrder = {
        userId: number;
        accessKeyId: number;
        orderId: string;
        datetime: Date;
      };
      const storedOrder = (
        orderId: string,
        datetime: string,
        owner: Partial<StoredOrder> = {},
      ): StoredOrder => ({
        userId,
        accessKeyId: 7,
        orderId,
        datetime: new Date(datetime),
        ...owner,
      });
      const oldest = storedOrder('OLDEST', '2024-01-10T00:00:00.000Z');
      const newest = storedOrder('NEWEST', '2024-02-10T10:00:00.703Z');
      // The open time of `newest`, rounded down, minus 1
      const newestSent = '1707559199';

      beforeEach(() => {
        jest.useFakeTimers({
          now: new Date(now),
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
      });
      afterEach(() => {
        jest.useRealTimers();
      });

      /** Answer the queries of a sync from these rows, by what each query asks for */
      const store = (rows: StoredOrder[]) => {
        prisma.order.findFirst.mockImplementation((({ where, orderBy }) => {
          const sign = orderBy.datetime === 'desc' ? -1 : 1;
          const [first = null] = rows
            .filter((row) =>
              Object.entries(where).every(([field, v]) => row[field] === v),
            )
            .sort(
              (a, b) => sign * (a.datetime.getTime() - b.datetime.getTime()),
            );
          return Promise.resolve(first);
        }) as any);
        prisma.order.findMany.mockImplementation((({ where }) =>
          Promise.resolve(
            rows.filter(
              (row) =>
                row.userId === where.userId &&
                where.orderId.in.includes(row.orderId),
            ),
          )) as any);
        prisma.order.createManyAndReturn.mockImplementation((({ data }) =>
          Promise.resolve(data)) as any);
      };

      /**
       * Sync an account that has these orders.
       *
       * @param account Order id => its open and close times
       * @returns The orders saved and skipped, and the period of each page asked for
       */
      const sync = async (
        syncMode: SyncMode,
        {
          stored = [],
          account = {},
          dates = [],
          pageSize,
          permissions,
        }: {
          stored?: StoredOrder[];
          account?: Record<string, [string, string]>;
          dates?: string[];
          pageSize?: number;
          permissions?: string[];
        },
      ) => {
        store(stored);
        const client = new KrakenExchange({
          userId,
          accessKeyId: 7,
          exchange: ExchangeNameEnum.KRAKEN,
          key: 'the-exchange-key',
          secret,
        });
        const requests = fakeNetwork(client.exchange, {
          ...krakenMarketAnswers,
          GetApiKeyInfo: jsonAnswer(krakenKeyInfo(permissions)),
          ClosedOrders: krakenAccount(
            Object.fromEntries(
              Object.entries(account).map(([id, [opened, closed]]) => [
                id,
                { opentm: seconds(opened), closetm: seconds(closed) },
              ]),
            ),
            pageSize,
          ),
        });
        createSpy.mockReturnValue(client);

        const [startDate, endDate] = dates.map((date) => new Date(date));
        const { saved, skipped } = await lastValueFrom(
          await service.syncOrders(
            userId,
            accessKey(secretCipher.encrypt(secret)),
            syncMode,
            startDate,
            endDate,
          ),
        );
        const [keyCheck, ...pages] = requests
          .filter((r) => r.endpoint === 'ClosedOrders')
          .map((r) => r.params);
        // The key check's own request asks for no window
        expect(keyCheck).toEqual({});
        return {
          saved: saved.orders.sort(),
          skipped: skipped.orders.sort(),
          periods: pages.map(({ start, end, closetime }) => ({
            start,
            end,
            closetime,
          })),
        };
      };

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
      const rangeSent = { start: '1705276799', end: '1705708800' };

      it.each([
        [SyncMode.ALL, 'nothing', [], { start: '0', end: nowSent }],
        [
          SyncMode.ALL,
          'orders',
          [oldest, newest],
          { start: '0', end: nowSent },
        ],
        [SyncMode.RECENT, 'nothing', [], { start: '0', end: nowSent }],
        [
          SyncMode.RECENT,
          'orders',
          [oldest, newest],
          { start: newestSent, end: nowSent },
        ],
        [SyncMode.RANGE, 'nothing', [], rangeSent],
        [SyncMode.RANGE, 'orders', [oldest, newest], rangeSent],
      ])(
        'should ask for the period of %s by close time, with %s stored',
        async (syncMode, _name, stored, period) => {
          const { periods } = await sync(syncMode, { stored, dates: range });

          expect(periods).toEqual([{ ...period, closetime: 'close' }]);

          // Only RANGE needs the dates; the others ignore them
          if (syncMode !== SyncMode.RANGE) {
            const withoutDates = await sync(syncMode, { stored });

            expect(withoutDates.periods).toEqual(periods);
          }
        },
      );

      it.each([
        [SyncMode.ALL, { start: '0', end: nowSent }],
        [SyncMode.RECENT, { start: newestSent, end: nowSent }],
        [SyncMode.RANGE, { start: '1707523199', end: '1709251200' }],
      ])(
        'should ask for the same period on every page of %s',
        async (syncMode, period) => {
          const { saved, periods } = await sync(syncMode, {
            stored: [newest],
            account: {
              A: ['2024-02-11T00:00:00Z', '2024-02-12T00:00:00Z'],
              B: ['2024-02-13T00:00:00Z', '2024-02-14T00:00:00Z'],
              C: ['2024-02-15T00:00:00Z', '2024-02-16T00:00:00Z'],
            },
            dates: ['2024-02-10T00:00:00Z', '2024-03-01T00:00:00Z'],
            pageSize: 1,
          });

          expect(saved).toEqual(['A', 'B', 'C']);
          expect(periods).toEqual(
            Array(3).fill({ ...period, closetime: 'close' }),
          );
        },
      );

      // Opened before the newest stored order, and closed after it
      it.each([SyncMode.RECENT, SyncMode.ALL])(
        'should fetch and save with %s an order that was still open at the last sync, and skip the stored one',
        async (syncMode) => {
          const { saved, skipped, periods } = await sync(syncMode, {
            stored: [newest],
            account: {
              NEWEST: ['2024-02-10T10:00:00.703Z', '2024-02-10T11:00:00Z'],
              'LONG-OPEN': ['2024-02-01T00:00:00Z', '2024-02-20T00:00:00Z'],
            },
          });

          // What makes Kraken give the order: with `both`, its open time would leave it out
          expect(periods).toEqual([
            {
              start: syncMode === SyncMode.ALL ? '0' : newestSent,
              end: nowSent,
              closetime: 'close',
            },
          ]);
          expect(saved).toEqual(['LONG-OPEN']);
          expect(skipped).toEqual(['NEWEST']);
        },
      );

      it('should recover with ALL, but not with RECENT, an order missed between the stored ones', async () => {
        const stored = [oldest, newest];
        const account: Record<string, [string, string]> = {
          MISSED: ['2024-01-20T00:00:00Z', '2024-01-21T00:00:00Z'],
        };

        expect(
          (await sync(SyncMode.RECENT, { stored, account })).saved,
        ).toEqual([]);
        expect((await sync(SyncMode.ALL, { stored, account })).saved).toEqual([
          'MISSED',
        ]);
      });

      it('should include with RECENT an order closed in the second that the newest one was opened in', async () => {
        const { saved } = await sync(SyncMode.RECENT, {
          stored: [newest],
          account: {
            'SAME-SECOND': ['2024-02-09T00:00:00Z', '2024-02-10T10:00:00Z'],
            'SECOND-BEFORE': ['2024-02-09T00:00:00Z', '2024-02-10T09:59:59Z'],
          },
        });

        expect(saved).toEqual(['SAME-SECOND']);
      });

      it('should start RECENT at the newest order of this user and this key', async () => {
        const later = '2024-02-25T00:00:00.000Z';
        const { periods } = await sync(SyncMode.RECENT, {
          stored: [
            storedOrder('OTHER-USER', later, { userId: userId + 1 }),
            storedOrder('OTHER-KEY', later, { accessKeyId: 8 }),
            storedOrder('BY-HAND', later, { accessKeyId: null }),
            oldest,
            newest,
          ],
        });

        expect(periods).toEqual([
          { start: newestSent, end: nowSent, closetime: 'close' },
        ]);
      });

      it('should hold the start of RECENT at now if the newest order is dated in the future', async () => {
        const { periods } = await sync(SyncMode.RECENT, {
          stored: [storedOrder('EDITED', '2030-01-01T00:00:00.000Z')],
        });

        expect(periods).toEqual([
          { start: nowSent, end: nowSent, closetime: 'close' },
        ]);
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
          { start: '1705276799', end: '1705708801' },
        ],
        [
          'an end in the future',
          ['2024-01-15T00:00:00.000Z', '2030-01-01T00:00:00.000Z'],
          { start: '1705276799', end: '1893456000' },
        ],
        [
          'a start equal to the end',
          ['2024-01-15T00:00:00.000Z', '2024-01-15T00:00:00.000Z'],
          { start: '1705276799', end: '1705276800' },
        ],
      ])('should accept a RANGE with %s', async (_name, dates, period) => {
        const { periods } = await sync(SyncMode.RANGE, { dates });

        expect(periods).toEqual([{ ...period, closetime: 'close' }]);
      });

      it.each([
        ['no start', undefined, new Date(range[1])],
        ['no end', new Date(range[0]), undefined],
        ['a start after its end', new Date(range[1]), new Date(range[0])],
      ])('should refuse a RANGE with %s', async (_name, startDate, endDate) => {
        await expect(
          service.syncOrders(
            userId,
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
      const exchangeSyncOrders = jest.fn(() =>
        defer(async () => {
          fetchOrders();
          return [{ ...ccxtOrderStatic, id: 'A' }];
        }),
      );

      beforeEach(() => {
        jest.clearAllMocks();
        validateCredentials.mockImplementation(acceptKey);
        createSpy.mockReturnValue({
          validateCredentials,
          syncOrders: exchangeSyncOrders,
        } as unknown as CryptoExchange);
        prisma.order.findMany.mockResolvedValue([]);
        prisma.order.createManyAndReturn.mockResolvedValue([
          { orderId: 'A' },
        ] as never);
      });

      const sync = async (
        syncMode = SyncMode.ALL,
        startDate?: Date,
        endDate?: Date,
      ) =>
        lastValueFrom(
          await service.syncOrders(
            userId,
            accessKey(secretCipher.encrypt(plainSecret)),
            syncMode,
            startDate,
            endDate,
          ),
        );

      it('should fetch and save the orders of an accepted key, after the check and with the same client', async () => {
        let checkEnded = false;
        validateCredentials.mockImplementation(async () => {
          await new Promise((resolve) => setImmediate(resolve));
          checkEnded = true;
          return { status: 'accepted' };
        });
        fetchOrders.mockImplementationOnce(() => expect(checkEnded).toBe(true));

        const response = await sync();

        expect(response.saved).toEqual({ orders: ['A'], count: 1 });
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
          expect(exchangeSyncOrders).not.toHaveBeenCalled();
          expect(prisma.order.createManyAndReturn).not.toHaveBeenCalled();
        },
      );

      it('should answer a bad date range before any call to the exchange', async () => {
        await expect(
          sync(SyncMode.RANGE, new Date('2024-02-01'), new Date('2024-01-01')),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(validateCredentials).not.toHaveBeenCalled();
        expect(exchangeSyncOrders).not.toHaveBeenCalled();
      });

      it.each([ExchangeNameEnum.BINANCE, ExchangeNameEnum.BITSTAMP])(
        'should not check a %s key, as its order sync is not built',
        async (exchange) => {
          createSpy.mockRestore();
          const checkSpy = jest
            .spyOn(BaseExchange.prototype, 'validateCredentials')
            .mockImplementation(acceptKey);

          const error = await service
            .syncOrders(
              userId,
              { ...accessKey(secretCipher.encrypt(plainSecret)), exchange },
              SyncMode.ALL,
            )
            .catch((err) => err);
          const checks = checkSpy.mock.calls.length;
          checkSpy.mockRestore();

          // A plain Error, so the client gets the generic 500
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(HttpException);
          expect(checks).toBe(0);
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
        prisma.order.findMany.mockReset().mockResolvedValue([]);
        prisma.order.createManyAndReturn.mockReset().mockResolvedValue([]);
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
          GetApiKeyInfo: jsonAnswer(krakenKeyInfo()),
          // The first one is for the key check
          ClosedOrders: [jsonAnswer(krakenOrdersPage({})), ...pages],
          ...others,
        });
        createSpy.mockReturnValue(client);

        const error = await service
          .syncOrders(
            userId,
            accessKey(secretCipher.encrypt(secret)),
            SyncMode.ALL,
          )
          .then((orders$) => lastValueFrom(orders$))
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
        'should answer %s in full, log its class and save nothing',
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
          expect(prisma.order.createManyAndReturn).not.toHaveBeenCalled();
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
          expect(prisma.order.createManyAndReturn).not.toHaveBeenCalled();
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
          .spyOn(KrakenExchange.prototype, 'syncOrders')
          .mockReturnValue(
            throwError(
              () => new CallNotAllowedError('kraken', 'POST x', 'no reason'),
            ),
          );

        const { answer, log } = await sync([]);

        expect(answer).toEqual(generic);
        expect(log).toContain('The order sync failed: CallNotAllowedError');
      });

      describe('after the fetch', () => {
        // Named, so that the stack in the log can be told from any other
        const databaseError = function failingQuery() {
          return new Error('the column is missing');
        };
        const duplicate = () =>
          new PrismaClientKnownRequestError('a duplicate row', {
            code: 'P2002',
            clientVersion: '0',
            meta: { target: ['orderId'] },
          });

        it.each<[string, () => void, string]>([
          [
            'the search for stored orders',
            () => prisma.order.findMany.mockRejectedValue(databaseError()),
            'Error: the column is missing',
          ],
          [
            'the insert',
            () =>
              prisma.order.createManyAndReturn.mockRejectedValue(
                databaseError(),
              ),
            'Error: the column is missing',
          ],
          [
            'the insert, with an error that the filter would answer with a 400',
            () =>
              prisma.order.createManyAndReturn.mockRejectedValue(duplicate()),
            'PrismaClientKnownRequestError: a duplicate row',
          ],
          [
            'the mapper',
            () =>
              jest
                .spyOn(OrderDtoMappers, 'ccxtToCreateOrderDbDto')
                .mockImplementation(() => {
                  throw databaseError();
                }),
            'Error: the column is missing',
          ],
        ])(
          'should log the message and stack of a failure in %s, and answer the generic 500',
          async (_name, fail, text) => {
            fail();

            const { answer, log } = await sync([page()]);

            expect(answer).toEqual(generic);
            expect(log).toContain(`The order sync failed: ${text}`);
            // The stack of the error itself, not of the one that replaces it
            expect(log).toMatch(
              text.startsWith('Prisma')
                ? /a duplicate row\n +at duplicate /
                : /the column is missing\n +at failingQuery /,
            );
          },
        );

        it('should log only the class of a ccxt error', async () => {
          prisma.order.findMany.mockRejectedValue(new BadSymbol(secretText));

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
          syncOrders: () => of([noFeeOrder, rejectedOrder, noStatusOrder]),
        } as unknown as CryptoExchange);
        prisma.order.findMany.mockResolvedValue([]);
        prisma.order.createManyAndReturn.mockResolvedValue([
          { orderId: 'NO-FEE' },
        ] as never);
      });

      it('saves an order without a fee and leaves out orders whose status has no match', async () => {
        const stored = secretCipher.encrypt(plainSecret);

        const response = await lastValueFrom(
          await service.syncOrders(userId, accessKey(stored), SyncMode.ALL),
        );

        expect(prisma.order.createManyAndReturn).toHaveBeenCalledTimes(1);
        const { data } = prisma.order.createManyAndReturn.mock.calls[0][0];
        const saved = data as { orderId: string; fee: unknown }[];
        expect(saved.map((o) => o.orderId)).toEqual(['NO-FEE']);
        expect(saved[0].fee).toBeNull();
        expect(response.saved.orders).not.toContain('REJECTED');
        expect(response.saved.orders).not.toContain('NO-STATUS');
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
        prisma.order.findMany.mockReset().mockResolvedValue([]);
        prisma.order.createManyAndReturn
          .mockReset()
          .mockImplementation((({ data }) =>
            Promise.resolve(data.map(({ orderId }) => ({ orderId })))) as any);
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
          ClosedOrders: jsonAnswer({ error: [], result: { closed } }),
        });
        createSpy.mockReturnValue(client);

        const response = await lastValueFrom(
          await service.syncOrders(
            userId,
            accessKey(secretCipher.encrypt(secret)),
            SyncMode.ALL,
          ),
        );
        const log = logSpies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
        // Nothing of an order but its id and the reason
        expect(log).not.toMatch(/SENTINEL|TAAAAA|XBTUSD|BTC\/USD|descr/);
        return {
          response,
          stored: prisma.order.createManyAndReturn.mock.calls.flatMap(
            ([{ data }]) => data as any[],
          ),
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
          const { response, stored, warnings } = await sync({
            FIRST: rawOrder(),
            MIDDLE: rawOrder(order),
            LAST: rawOrder(),
          });

          expect(stored.map((o) => o.orderId)).toEqual(['FIRST', 'LAST']);
          expect(warnings).toEqual([`Order "MIDDLE" is not saved: ${reason}`]);
          expect(response).toEqual({
            saved: { orders: ['FIRST', 'LAST'], count: 2 },
            skipped: { orders: [], count: 0 },
            notSaved: { orders: [{ orderId: 'MIDDLE', reason }], count: 1 },
          });
        },
      );

      it('should store a filled order of a pair that Kraken no longer lists', async () => {
        const { response, stored, warnings } = await sync({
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
        expect(response.saved).toEqual({ orders: ['DELISTED'], count: 1 });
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
        expect(first.response).toEqual({
          saved: { orders: [], count: 0 },
          skipped: { orders: [], count: 0 },
          notSaved: {
            orders: [
              { orderId: 'O-1', reason: 'it has no price' },
              { orderId: 'O-2', reason: 'it has no price' },
            ],
            count: 2,
          },
        });
        expect(first.stored).toEqual([]);
        expect(first.warnings).toEqual(expected);

        const second = await sync(orders);
        expect(second.warnings).toEqual([...expected, ...expected]);
        expect(second.response.notSaved).toEqual(first.response.notSaved);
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

    describe('response', () => {
      const orders = ['A', 'B', 'C', 'D'].map((id) => ({
        ...ccxtOrderStatic,
        id,
      }));

      beforeEach(() => {
        createSpy.mockReturnValue({
          validateCredentials: acceptKey,
          syncOrders: () => of(orders),
        } as unknown as CryptoExchange);
        // "A" was already stored before the sync
        prisma.order.findMany.mockResolvedValue([
          { id: 1, orderId: 'A' },
        ] as never);
        // "C" was stored by someone else between the check and the insert:
        // the insert skips it as a duplicate
        prisma.order.createManyAndReturn.mockResolvedValue([
          { orderId: 'B' },
          { orderId: 'D' },
        ] as never);
      });

      it('lists and counts only the orders really saved, and reports the duplicates as skipped', async () => {
        const stored = secretCipher.encrypt(plainSecret);

        const response = await lastValueFrom(
          await service.syncOrders(userId, accessKey(stored), SyncMode.ALL),
        );

        const { data, skipDuplicates } =
          prisma.order.createManyAndReturn.mock.calls[0][0];
        expect(skipDuplicates).toBe(true);
        expect((data as { orderId: string }[]).map((o) => o.orderId)).toEqual([
          'B',
          'C',
          'D',
        ]);
        expect(response.saved).toEqual({ orders: ['B', 'D'], count: 2 });
        expect(response.skipped).toEqual({ orders: ['A', 'C'], count: 2 });
      });

      it("looks for stored orders of the key's exchange or of none, and saves the new ones with that exchange", async () => {
        const stored = secretCipher.encrypt(plainSecret);

        await lastValueFrom(
          await service.syncOrders(userId, accessKey(stored), SyncMode.ALL),
        );

        expect(prisma.order.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              userId,
              orderId: { in: ['A', 'B', 'C', 'D'] },
              OR: [{ exchange: ExchangeNameEnum.KRAKEN }, { exchange: null }],
            },
          }),
        );
        const { data } = prisma.order.createManyAndReturn.mock.calls[0][0];
        expect(
          (data as { accessKeyId: number; exchange: string }[]).map(
            ({ accessKeyId, exchange }) => ({ accessKeyId, exchange }),
          ),
        ).toEqual(
          Array(3).fill({ accessKeyId: 7, exchange: ExchangeNameEnum.KRAKEN }),
        );
      });

      it('lists an order once as skipped when a synced row and one entered by hand both hold its id', async () => {
        prisma.order.findMany.mockResolvedValue([
          { id: 1, orderId: 'A' },
          { id: 2, orderId: 'A' },
        ] as never);
        prisma.order.createManyAndReturn.mockResolvedValue([
          { orderId: 'B' },
          { orderId: 'C' },
          { orderId: 'D' },
        ] as never);
        const stored = secretCipher.encrypt(plainSecret);

        const response = await lastValueFrom(
          await service.syncOrders(userId, accessKey(stored), SyncMode.ALL),
        );

        expect(response.skipped).toEqual({ orders: ['A'], count: 1 });
      });
    });
  });
});
