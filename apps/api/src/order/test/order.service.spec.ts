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
  krakenMarketAnswers,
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
          Balance: denied,
          CancelOrder: denied,
          Ledgers: denied,
          WithdrawStatus: denied,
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
        expect(log).not.toMatch(/text-of-the-exchange|E[A-Z][A-Za-z]+:/);
        expect(log).not.toContain(secret);
        expect(log).not.toContain(plainSecret);
        expect(status).toHaveBeenCalledTimes(1);
        return {
          answer: [...status.mock.calls[0], ...json.mock.calls[0]],
          log,
          pageRequests:
            requests.filter((r) => r.endpoint === 'ClosedOrders').length - 1,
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
          'an error that nobody knows',
          refuse('EUnknown:Something'),
          generic,
          'ExchangeError',
          1,
        ],
      ])(
        'should answer %s in full, log only its class and save nothing',
        async (_name, failure, expected, errorClass, attempts) => {
          const { answer, log, pageRequests } = await sync([
            page('c'),
            // More than may be asked for
            ...Array<FakeAnswer>(5).fill(failure),
          ]);

          expect(answer).toEqual(expected);
          expect(log.split('\n')).toContain(
            `The order sync failed: ${errorClass}`,
          );
          expect(pageRequests).toBe(1 + attempts);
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
