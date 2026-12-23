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
import { Test } from '@nestjs/testing';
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
import { defer, lastValueFrom, of } from 'rxjs';
import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { BaseExchange, SyncMode } from '@lib/exchange/exchange.base';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';
import {
  FakeAnswer,
  fakeNetwork,
  jsonAnswer,
  krakenMarketAnswers,
  krakenOrdersPage,
} from '@lib/exchange/stubs';
import { CryptoExchange } from '@lib/exchange/types';
import { GlobalExceptionFilter } from '@shared/filters/global-exception.filter';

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

    describe('a failed fetch from Kraken', () => {
      const ccxtText = 'text-of-the-exchange';

      afterEach(() => {
        jest.restoreAllMocks();
      });

      it.each<[string, FakeAnswer, string]>([
        [
          'an error in an HTTP 200 answer',
          jsonAnswer({ error: ['EAPI:Invalid key'], text: ccxtText }),
          'AuthenticationError',
        ],
        [
          'an HTTP error, whose answer ccxt puts in its message',
          jsonAnswer({ text: ccxtText }, 429),
          'RateLimitExceeded',
        ],
        [
          'a connection that fails',
          () => Promise.reject(new TypeError(ccxtText)),
          'NetworkError',
        ],
      ])(
        'should save nothing and log only the class on %s',
        async (_name, answer, errorClass) => {
          const logSpies = (['log', 'warn', 'error'] as const).map((level) =>
            jest.spyOn(Logger.prototype, level).mockReturnValue(),
          );
          const client = new KrakenExchange({
            userId,
            accessKeyId: 7,
            exchange: ExchangeNameEnum.KRAKEN,
            key: 'the-exchange-key',
            // Requests are signed for real, which needs a base64 secret
            secret: Buffer.from(plainSecret).toString('base64'),
          });
          jest
            .spyOn(client, 'validateCredentials')
            .mockImplementation(acceptKey);
          fakeNetwork(client.exchange, {
            ...krakenMarketAnswers,
            ClosedOrders: [
              jsonAnswer(
                krakenOrdersPage({ 'O-1': 1 }, { cursor: { next: 'c' } }),
              ),
              // More than once, as a rate limit is retried
              ...Array<FakeAnswer>(3).fill(answer),
            ],
          });
          createSpy.mockReturnValue(client);
          prisma.order.createManyAndReturn.mockClear();

          const sync = await service.syncOrders(
            userId,
            accessKey(secretCipher.encrypt(plainSecret)),
            SyncMode.ALL,
          );
          const error = await lastValueFrom(sync).catch((err) => err);
          // The filter logs the message and the stack of what the service throws
          const json = jest.fn();
          new GlobalExceptionFilter().catch(error, {
            switchToHttp: () => ({
              getResponse: () => ({ status: () => ({ json }) }),
            }),
          } as unknown as ArgumentsHost);

          expect(prisma.order.createManyAndReturn).not.toHaveBeenCalled();
          expect(json).toHaveBeenCalledWith({
            statusCode: 500,
            message: 'Internal server error',
          });
          const logged = logSpies.flatMap((spy) => spy.mock.calls.flat());
          for (const entry of logged) {
            expect(typeof entry).toBe('string');
            expect(entry).not.toMatch(/text-of-the-exchange|EAPI/);
          }
          expect(logged).toContain(`The order sync failed: ${errorClass}`);
        },
      );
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
    });
  });
});
