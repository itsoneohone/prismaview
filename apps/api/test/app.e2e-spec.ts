import { readFileSync } from 'fs';
import { join } from 'path';
import * as pactum from 'pactum';
import { Test } from '@nestjs/testing';
import { HttpStatus, Logger } from '@nestjs/common';
import { ExchangeNameEnum, Prisma } from '@/generated/prisma/client';
import { INestApplication } from '@nestjs/common';
import { AuthDto } from '@auth/dto';
import { PrismaService } from '@prismaModule/prisma.service';
import { appMetadata } from '@app/app.module';
import { setupPipes } from '@app/app.config';
import { AccessKeyStub, CreateAccessKeyDtoStub } from '@access-key/stubs';
import { CreateOrderDtoStub, OrderStub, ccxtOrderStatic } from '@order/stubs';
import { OrderDtoMappers } from '@order/dto';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import {
  krakenKeyInfo,
  orderRows,
  syncSession,
  syncSessionOf,
} from '@lib/exchange/stubs';
import { getRandomAmount } from '@shared/utils/amounts';
import { AccessKeyService } from '@access-key/access-key.service';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { OrderService } from '@order/order.service';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import { UserService } from '@user/user.service';
import { PriceService } from '@price/price.service';
import { SyncMode } from '@lib/exchange/exchange.base';
import {
  calculateOrderAmounts,
  getTickerSymbols,
} from 'src/order/common/utils';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import {
  buildPVCacheGenerationKey,
  buildPVCacheKey,
  clearPVUserCache,
} from '@shared/cache';
import { assertTestDatabase } from './assert-test-database';

// The part of the Redis client the cache TTL test uses
interface RedisKeysClient {
  scanIterator(options: {
    MATCH: string;
    COUNT?: number;
  }): AsyncIterable<string | string[]>;
  pTTL(key: string): Promise<number>;
}

describe('App e2e', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accessKeyService: AccessKeyService;
  let secretCipher: SecretCipherService;
  let syncJobs: OrderSyncJobService;

  // Wait for the end of a sync that was answered with a 202, and give the state of its job
  const syncResult = async (token: string, jobId: number) => {
    await syncJobs.waitForJobs();
    return pactum
      .spec()
      .get('/order/sync/{jobId}')
      .withPathParams('jobId', jobId)
      .withBearerToken(token)
      .expectStatus(HttpStatus.OK)
      .returns('res.body');
  };

  // An access key row as the app stores it: with its secret encrypted
  const encryptedAccessKeyStub = (userId: number) => {
    const stub = AccessKeyStub(userId);
    return { ...stub, secret: secretCipher.encrypt(stub.secret) };
  };

  beforeAll(async () => {
    const APP_PORT = process.env.APP_PORT;
    const module = await Test.createTestingModule(appMetadata).compile();
    // Check the value PrismaService connects with, before the app starts
    assertTestDatabase(module.get(ConfigService).get<string>('DATABASE_URL'));
    app = module.createNestApplication();

    prisma = app.get(PrismaService);
    accessKeyService = app.get(AccessKeyService);
    secretCipher = app.get(SecretCipherService);
    syncJobs = app.get(OrderSyncJobService, { strict: false });

    // Set up pipes
    setupPipes(app);

    // Setup decimal precision
    Prisma.Decimal.set({ rounding: 8 });

    await app.init();
    await app.listen(APP_PORT);
    await prisma.cleanDB();

    pactum.request.setBaseUrl(`http://localhost:${APP_PORT}`);
  });

  afterAll(async () => {
    // Closing the app runs the module destroy hooks: the HTTP server stops
    // and the cache manager disconnects its stores (including Redis).
    await app?.close();
    // No request can start a sync any more. One that a failed test left behind still needs the
    // database, so wait for it
    await syncJobs?.waitForJobs();
    // PrismaService has no destroy hook, so disconnect it explicitly
    await prisma?.$disconnect();
  });

  describe('App module', () => {
    it('should be defined', () => {
      expect(app).toBeDefined();
    });

    // Each service is provided by its own module only, so the app holds one
    // instance of it
    it.each([
      ['OrderService', OrderService],
      ['OrderSyncJobService', OrderSyncJobService],
      ['UserService', UserService],
      ['PriceService', PriceService],
    ])('should hold a single %s', (_name, service) => {
      expect(app.get(service, { strict: false, each: true })).toHaveLength(1);
    });
  });

  describe('Status', () => {
    it('should answer with the name and version from package.json', () => {
      // Read apps/api/package.json from disk at run time, so the expected
      // values do not depend on how the app itself resolves them
      const packageJson = JSON.parse(
        readFileSync(join(__dirname, '..', 'package.json'), 'utf8'),
      );
      const expectedName: unknown = packageJson.name;
      const expectedVersion: unknown = packageJson.version;
      expect(typeof expectedName).toBe('string');
      expect(expectedName).not.toBe('');
      expect(typeof expectedVersion).toBe('string');
      expect(expectedVersion).not.toBe('');

      return pactum
        .spec()
        .get('/status')
        .expectStatus(HttpStatus.OK)
        .expectJson({
          name: expectedName,
          version: expectedVersion,
        });
    });
  });

  describe('Auth', () => {
    const dto: AuthDto = {
      email: 'bsoug2@mailinator.com',
      password: 'qwerty1!',
    };

    describe('sign up', () => {
      it('should signup', () => {
        return pactum
          .spec()
          .post('/auth/signup')
          .withBody(dto)
          .expectStatus(201);
      });

      it('should name the field when the email is already taken', () => {
        return pactum
          .spec()
          .post('/auth/signup')
          .withBody(dto)
          .expectStatus(HttpStatus.BAD_REQUEST)
          .expectJsonLike({
            message: [{ field: 'email', error: ['email already exists'] }],
          });
      });
    });

    describe('sign in', () => {
      it('should signin', () => {
        return pactum
          .spec()
          .post('/auth/signin')
          .withBody(dto)
          .expectStatus(200)
          .stores('accessToken', 'access_token')
          .expectBodyContains('access_token');
      });
    });

    describe('user', () => {
      it('should get user', () => {
        return pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.OK)
          .expectBodyContains(dto.email)
          .stores('userId', 'id');
      });

      it('answers 403 to a signed-in user who is not an admin on an admin route', () => {
        return pactum
          .spec()
          .get('/user/all')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.FORBIDDEN);
      });

      it('still answers 401 to a request with no token on an admin route', () => {
        return pactum
          .spec()
          .get('/user/all')
          .expectStatus(HttpStatus.UNAUTHORIZED);
      });
    });
  });

  describe('Error filter', () => {
    let errorLogSpy: jest.SpyInstance;

    beforeEach(() => {
      errorLogSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it.each([
      ['a plain Error', () => new Error('internal detail: db at 10.0.0.1')],
      [
        'a Prisma error other than P2002',
        () =>
          new Prisma.PrismaClientKnownRequestError(
            'internal detail: record to update not found',
            { code: 'P2025', clientVersion: 'test' },
          ),
      ],
    ])(
      'answers %s with a generic 500 and logs it',
      async (_name, makeError) => {
        const error = makeError();
        jest.spyOn(UserService.prototype, 'getMe').mockRejectedValue(error);

        const res = await pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.INTERNAL_SERVER_ERROR)
          .returns(({ res }) => res);

        expect(res.body).toEqual({
          statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
          message: 'Internal server error',
        });
        expect(JSON.stringify(res.body)).not.toContain('internal detail');
        expect(errorLogSpy).toHaveBeenCalledWith(
          expect.stringContaining('internal detail'),
          expect.anything(),
        );
      },
    );
  });

  // The real key check runs here, up to ccxt's transport, which is faked
  describe('AccessKey check', () => {
    const secret = Buffer.from('e2e-secret-to-hide').toString('base64');
    const ccxtText = 'text-of-the-exchange';
    type Answer = (signal: AbortSignal) => Promise<Response>;

    const json =
      (body: object, status = 200): Answer =>
      async () =>
        new Response(JSON.stringify(body), { status });
    const denied = json({ error: ['EGeneral:Permission denied'] });
    const readOnlyKey: Record<string, Answer> = {
      ClosedOrders: json({ error: [], result: { closed: {}, count: 0 } }),
      GetApiKeyInfo: json(krakenKeyInfo()),
    };
    const bitstampDenied = json(
      { status: 'error', reason: 'No permission found', code: 'API0003' },
      403,
    );
    const bitstampReadOnlyKey: Record<string, Answer> = {
      user_transactions: json([]),
      account_balances: bitstampDenied,
      cancel_order: bitstampDenied,
      all: bitstampDenied, // open_orders/all/
      'withdrawal-requests': bitstampDenied,
      btcusd: bitstampDenied, // the six order calls
      btc_withdrawal: bitstampDenied,
      'transfer-to-main': bitstampDenied,
      'transfer-from-main': bitstampDenied,
    };

    const outages: [string, Answer][] = [
      [
        'a network error',
        () =>
          Promise.reject(
            new TypeError('fetch failed', { cause: new Error(ccxtText) }),
          ),
      ],
      [
        'a timeout',
        (signal) =>
          new Promise((_, reject) =>
            signal.addEventListener('abort', () =>
              reject(new DOMException(ccxtText, 'AbortError')),
            ),
          ),
      ],
      ['an outage (HTTP 503)', json({ text: ccxtText }, 503)],
      [
        'an outage in an HTTP 200 body',
        json({ error: ['EService:Unavailable'], text: ccxtText }),
      ],
      [
        'EHOSTUNREACH',
        () =>
          Promise.reject(
            Object.assign(new Error(ccxtText), { code: 'EHOSTUNREACH' }),
          ),
      ],
      [
        'a connection dropped while the body is read',
        async () =>
          new Response(
            new ReadableStream({
              start: (controller) =>
                controller.error(
                  new TypeError('terminated', { cause: new Error(ccxtText) }),
                ),
            }),
          ),
      ],
      [
        'HTTP 523',
        async () => new Response(`<p>${ccxtText}</p>`, { status: 523 }),
      ],
      [
        'a page that is not JSON with HTTP 200',
        async () => new Response(`<p>${ccxtText}</p>`),
      ],
    ];

    let warnSpy: jest.SpyInstance;
    let errorSpy: jest.SpyInstance;

    beforeEach(() => {
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
      errorSpy = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    // Make the exchange give these answers, by the last part of the path. Returns the list of
    // the endpoints called, which grows with each call
    const fakeTransport = (answers: Record<string, Answer>) => {
      const called: string[] = [];
      const create = ExchangeFactory.create.bind(ExchangeFactory);
      jest.spyOn(ExchangeFactory, 'create').mockImplementation((dto) => {
        const created = create(dto);
        Object.assign(created.exchange, {
          enableRateLimit: false,
          timeout: 50,
          fetchImplementation: (url: string, { signal }) => {
            const endpoint = new URL(url).pathname
              .split('/')
              .filter(Boolean)
              .pop();
            called.push(endpoint);
            const answer = answers[endpoint];
            return answer
              ? answer(signal)
              : Promise.reject(new Error(`No answer for ${endpoint}`));
          },
        });
        return created;
      });
      return called;
    };

    // Add a key while the exchange gives these answers
    const addKey = async (
      exchange: ExchangeNameEnum,
      answers: Record<string, Answer>,
    ) => {
      fakeTransport(answers);
      const count = await prisma.accessKey.count();

      const res = await pactum
        .spec()
        .post('/access-key')
        .withBearerToken('$S{accessToken}')
        .withBody({ ...CreateAccessKeyDtoStub('e2e-key', secret), exchange })
        .returns(({ res }) => res);

      // No key of these tests is accepted
      expect(await prisma.accessKey.count()).toBe(count);
      const text = JSON.stringify(res.body);
      const logged = JSON.stringify([
        ...warnSpy.mock.calls,
        ...errorSpy.mock.calls,
      ]);
      expect(text).not.toContain(ccxtText);
      expect(text).not.toMatch(/kraken|bitstamp|binance|EService|EGeneral/i);
      expect(logged).not.toContain(ccxtText);
      for (const output of [text, logged]) {
        expect(output).not.toContain(secret);
      }
      return { status: res.statusCode, body: res.body };
    };

    describe.each(['ClosedOrders', 'GetApiKeyInfo'])('in %s', (endpoint) => {
      it.each(outages)('should answer 502 on %s', async (_name, answer) => {
        await expect(
          addKey(ExchangeNameEnum.KRAKEN, {
            ...readOnlyKey,
            [endpoint]: answer,
          }),
        ).resolves.toEqual({
          status: HttpStatus.BAD_GATEWAY,
          body: {
            statusCode: HttpStatus.BAD_GATEWAY,
            message:
              'Could not reach the exchange to check the key. Try again.',
            error: 'Bad Gateway',
          },
        });
        const logged = [...warnSpy.mock.calls, ...errorSpy.mock.calls].flat();
        expect(logged).toContainEqual(
          expect.stringMatching(
            /NetworkError|RequestTimeout|ExchangeNotAvailable/,
          ),
        );
      });
    });

    it.each<[string, ExchangeNameEnum, Record<string, Answer>, string]>([
      [
        'a wrong key',
        ExchangeNameEnum.KRAKEN,
        {
          ...readOnlyKey,
          ClosedOrders: json({ error: ['EAPI:Invalid key'], text: ccxtText }),
        },
        'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
      ],
      [
        'a key that is denied the trades',
        ExchangeNameEnum.KRAKEN,
        { ...readOnlyKey, ClosedOrders: denied },
        'The provided API key cannot read your trades. Turn on this permission: "Query closed orders & trades". See "Exchange key permissions" in the README.',
      ],
      [
        'an unexpected error instead of the list of permissions',
        ExchangeNameEnum.KRAKEN,
        {
          ...readOnlyKey,
          GetApiKeyInfo: json({
            error: ['EGeneral:Something new'],
            text: ccxtText,
          }),
        },
        'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
      ],
      [
        'a Kraken key with a refused and an odd permission',
        ExchangeNameEnum.KRAKEN,
        {
          ...readOnlyKey,
          GetApiKeyInfo: json(
            krakenKeyInfo([
              'query-closed-trades',
              'query-funds',
              `Odd ${ccxtText}`,
            ]),
          ),
        },
        'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Query Funds", "permissions that this app does not know". See "Exchange key permissions" in the README.',
      ],
      [
        'an unexpected error of Bitstamp',
        ExchangeNameEnum.BITSTAMP,
        { user_transactions: json({ error: 'Something new', text: ccxtText }) },
        'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
      ],
      [
        'a Bitstamp key that may cancel and withdraw',
        ExchangeNameEnum.BITSTAMP,
        {
          ...bitstampReadOnlyKey,
          cancel_order: json({ error: 'Order not found.', text: ccxtText }),
          btc_withdrawal: json(
            {
              status: 'error',
              reason: { amount: ['Ensure this value is greater than 0.'] },
              text: ccxtText,
            },
            400,
          ),
        },
        'The provided API key can do more than read your trades. Make sure these permissions are turned off: "Cancel orders", "Create crypto withdrawals". See "Exchange key permissions" in the README.',
      ],
    ])(
      'should answer 403 without the text of the exchange on %s',
      async (_name, exchange, answers, message) => {
        await expect(addKey(exchange, answers)).resolves.toEqual({
          status: HttpStatus.FORBIDDEN,
          body: {
            statusCode: HttpStatus.FORBIDDEN,
            message,
            error: 'Forbidden',
          },
        });
      },
    );

    describe('before a sync', () => {
      const checkCalls = ['ClosedOrders', 'GetApiKeyInfo'];
      const order = { ...ccxtOrderStatic, id: `E2E-KEY-CHECK-${Date.now()}` };
      let userId: number;
      let accessKeyId: number;
      let fetchSpy: jest.SpyInstance;

      beforeEach(async () => {
        userId = await pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.OK)
          .returns('id');
        const key = await prisma.accessKey.create({
          data: {
            ...AccessKeyStub(userId),
            secret: secretCipher.encrypt(secret),
          },
        });
        accessKeyId = key.id;
        // The key check is real; the fetch of the orders is not
        fetchSpy = jest
          .spyOn(KrakenExchange.prototype, 'withSyncSession')
          .mockImplementation(syncSessionOf([order]));
      });
      afterEach(async () => {
        await syncJobs.waitForJobs();
        await prisma.order.deleteMany({ where: { accessKeyId } });
        await prisma.accessKey.delete({ where: { id: accessKeyId } });
      });

      const syncKey = async (body: object = { syncMode: SyncMode.ALL }) => {
        const res = await pactum
          .spec()
          .post('/order/sync')
          .withBearerToken('$S{accessToken}')
          .withBody({ accessKeyId, ...body })
          .returns(({ res }) => res);
        return { status: res.statusCode, body: res.body };
      };
      const storedOrders = () => prisma.order.count({ where: { accessKeyId } });

      it('should sync with a key that can only read trades', async () => {
        const called = fakeTransport(readOnlyKey);

        const { status, body } = await syncKey();

        expect(status).toBe(HttpStatus.ACCEPTED);
        expect(body).toEqual({ jobId: expect.any(Number) });
        const job = await syncResult('$S{accessToken}', body.jobId);
        expect(job).toMatchObject({ state: 'DONE', savedCount: 1 });
        expect(called).toEqual(checkCalls);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(await storedOrders()).toBe(1);
      });

      it.each<[string, Record<string, Answer>, HttpStatus, string]>([
        [
          'a wrong key',
          { ClosedOrders: json({ error: ['EAPI:Invalid key'] }) },
          HttpStatus.FORBIDDEN,
          'did not accept',
        ],
        [
          'a key that is denied the trades',
          { ClosedOrders: denied },
          HttpStatus.FORBIDDEN,
          '"Query closed orders & trades"',
        ],
        [
          'a key that was widened',
          {
            GetApiKeyInfo: json(
              krakenKeyInfo([
                'query-closed-trades',
                'close-trades',
                'modify-trades',
                'query-funds',
              ]),
            ),
          },
          HttpStatus.FORBIDDEN,
          'turned off: "Query Funds", "Create & modify orders", "Cancel & close orders".',
        ],
        [
          'an exchange that cannot be reached',
          { ClosedOrders: outages[0][1] },
          HttpStatus.BAD_GATEWAY,
          'Could not reach the exchange to check the key. Try again.',
        ],
      ])(
        'should answer %s as when the key is added, and fetch and save nothing',
        async (_name, answers, status, message) => {
          const all = { ...readOnlyKey, ...answers };
          const added = await addKey(ExchangeNameEnum.KRAKEN, all);
          jest.mocked(ExchangeFactory.create).mockRestore();
          fakeTransport(all);

          const synced = await syncKey();

          expect(synced).toEqual(added);
          expect(synced.status).toBe(status);
          expect(synced.body.message).toContain(message);
          // A 502 says nothing about the key, so it does not point to the README
          expect(
            synced.body.message.endsWith(
              ' See "Exchange key permissions" in the README.',
            ),
          ).toBe(status === HttpStatus.FORBIDDEN);
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(await storedOrders()).toBe(0);
          expect(
            await prisma.orderSyncJob.count({ where: { accessKeyId } }),
          ).toBe(0);
        },
      );

      it('should answer 400 to a bad date range without calling the exchange', async () => {
        const called = fakeTransport(readOnlyKey);

        const { status } = await syncKey({
          syncMode: SyncMode.RANGE,
          startDate: '2024-02-01',
          endDate: '2024-01-01',
        });

        expect(status).toBe(HttpStatus.BAD_REQUEST);
        expect(called).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    });
  });

  describe('AccessKey', () => {
    let krakenKey;
    let krakenSecret;
    let akDto1;
    let akDto2;
    let validateApiCredentialsSpy;

    beforeAll(() => {
      // Fake credentials: validateCredentials() is mocked in these tests.
      krakenKey = 'e2e-fake-kraken-key';
      krakenSecret = 'e2e-fake-kraken-secret';
      akDto1 = CreateAccessKeyDtoStub(krakenKey, krakenSecret);
      akDto2 = CreateAccessKeyDtoStub(krakenKey, krakenSecret);
    });

    beforeEach(() => {
      validateApiCredentialsSpy = jest.spyOn(
        accessKeyService,
        'validateApiCredentials',
      );
      validateApiCredentialsSpy.mockImplementation(() => Promise.resolve());
    });
    afterAll(() => {
      validateApiCredentialsSpy?.mockRestore();
    });

    it('create access key', async () => {
      await Promise.all([
        pactum
          .spec()
          .post('/access-key')
          .withBearerToken('$S{accessToken}')
          .withBody(akDto1)
          .expectStatus(HttpStatus.CREATED)
          .expectJsonLike({
            name: akDto1.name,
            exchange: akDto1.exchange,
            userId: '$S{userId}',
          })
          .stores('accessKeyId1', 'id'),
        pactum
          .spec()
          .post('/access-key')
          .withBearerToken('$S{accessToken}')
          .withBody(akDto2)
          .expectStatus(HttpStatus.CREATED)
          .expectJsonLike({
            name: akDto2.name,
            exchange: akDto2.exchange,
            userId: '$S{userId}',
          })
          .stores('accessKeyId2', 'id'),
      ]);
    });
    it('stores the secret encrypted and returns it in no response', async () => {
      const dto = CreateAccessKeyDtoStub(krakenKey, 'e2e-secret-to-hide');
      const created = await pactum
        .spec()
        .post('/access-key')
        .withBearerToken('$S{accessToken}')
        .withBody(dto)
        .expectStatus(HttpStatus.CREATED)
        .returns('res.body');
      expect(created).not.toHaveProperty('secret');

      const stored = await prisma.accessKey.findUnique({
        where: { id: created.id },
      });
      expect(stored.secret).not.toEqual(dto.secret);
      expect(stored.secret).not.toContain(dto.secret);
      expect(secretCipher.decrypt(stored.secret)).toEqual(dto.secret);

      const listed = await pactum
        .spec()
        .get('/access-key')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.OK)
        .returns('res.body');
      expect(listed.data.map((k: { id: number }) => k.id)).toContain(
        created.id,
      );
      for (const k of listed.data) {
        expect(k).not.toHaveProperty('secret');
      }

      const deleted = await pactum
        .spec()
        .delete('/access-key/{id}')
        .withPathParams('id', created.id)
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.NO_CONTENT)
        .returns(({ res }) => res);

      for (const body of [
        JSON.stringify(created),
        JSON.stringify(listed),
        deleted.text ?? '',
      ]) {
        expect(body).not.toContain(dto.secret);
        expect(body).not.toContain(stored.secret);
      }
    });
    it('get all access keys', () => {
      return pactum
        .spec()
        .get('/access-key')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({
          count: 2,
          hasMore: false,
        })
        .expectBodyContains('$S{accessKeyId1}')
        .expectBodyContains('$S{accessKeyId2}');
    });
    it('delete access keys by Id', async () => {
      await pactum
        .spec()
        .delete('/access-key/{id}')
        .withPathParams('id', '$S{accessKeyId2}')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.NO_CONTENT);

      return pactum
        .spec()
        .get('/access-key')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({
          count: 1,
          hasMore: false,
        })
        .expectBodyContains('$S{accessKeyId1}');
    });

    // GET /access-key is cached per user. Creating or deleting a key must clear
    // the cached list of that user only. The test clears no cache itself: every
    // list request goes through the app and its real cache.
    describe('cached list', () => {
      // Two fresh users, so the counts below do not depend on the tests above
      const ownerDto: AuthDto = {
        email: 'cache-owner@mailinator.com',
        password: 'qwerty1!',
      };
      const otherDto: AuthDto = {
        email: 'cache-other@mailinator.com',
        password: 'qwerty1!',
      };

      async function signUpAndIn(dto: AuthDto, prefix: string) {
        await pactum
          .spec()
          .post('/auth/signup')
          .withBody(dto)
          .expectStatus(HttpStatus.CREATED);
        await pactum
          .spec()
          .post('/auth/signin')
          .withBody(dto)
          .expectStatus(HttpStatus.OK)
          .stores(`${prefix}Token`, 'access_token');
        return pactum
          .spec()
          .get('/user/me')
          .withBearerToken(`$S{${prefix}Token}`)
          .expectStatus(HttpStatus.OK)
          .stores(`${prefix}UserId`, 'id')
          .returns('id');
      }

      function getList(prefix: string, query?: Record<string, number>) {
        const spec = pactum
          .spec()
          .get('/access-key')
          .withBearerToken(`$S{${prefix}Token}`);
        if (query) {
          spec.withQueryParams(query);
        }
        return spec.expectStatus(HttpStatus.OK).returns('res.body');
      }

      const ids = (body: { data: { id: number }[] }) =>
        body.data.map((accessKey) => accessKey.id);

      it("shows the owner's new and deleted key at once and leaves another user's cached list alone", async () => {
        await signUpAndIn(ownerDto, 'cacheOwner');
        const otherUserId: number = await signUpAndIn(otherDto, 'cacheOther');

        // Both users request their list: each list is now cached
        const ownerBefore = await getList('cacheOwner');
        expect(ownerBefore.count).toBe(0);
        const otherBefore = await getList('cacheOther');
        expect(otherBefore.count).toBe(0);

        // Give the other user a key straight in the database. This bypasses the
        // app, so nothing clears the other user's cached list: as long as that
        // entry is cached, the app keeps answering with the empty list.
        const otherKey = await prisma.accessKey.create({
          data: AccessKeyStub(otherUserId),
        });

        // The owner creates a key: the owner's cached list must not be served
        const created = await pactum
          .spec()
          .post('/access-key')
          .withBearerToken('$S{cacheOwnerToken}')
          .withBody(CreateAccessKeyDtoStub(krakenKey, krakenSecret))
          .expectStatus(HttpStatus.CREATED)
          .returns('res.body');

        const ownerAfterCreate = await getList('cacheOwner');
        expect(ownerAfterCreate.count).toBe(1);
        expect(ids(ownerAfterCreate)).toEqual([created.id]);

        // The owner deletes the key, with the list cached again just above
        await pactum
          .spec()
          .delete('/access-key/{id}')
          .withPathParams('id', created.id)
          .withBearerToken('$S{cacheOwnerToken}')
          .expectStatus(HttpStatus.NO_CONTENT);

        const ownerAfterDelete = await getList('cacheOwner');
        expect(ownerAfterDelete.count).toBe(0);
        expect(ids(ownerAfterDelete)).not.toContain(created.id);

        // The other user's list is still the cached one: it does not show the
        // key that is in the database. Had the owner's create or delete cleared
        // the other user's entry, the app would have read the key from the
        // database here.
        const otherAfter = await getList('cacheOther');
        expect(otherAfter).toEqual(otherBefore);
        expect(ids(otherAfter)).not.toContain(otherKey.id);

        // Control: the same list under another cache key (a query string never
        // requested before) is read from the database and does show the key.
        // So the empty list above came from the cache, not from the database.
        const otherUncached = await getList('cacheOther', {
          limit: 20,
          offset: 0,
        });
        expect(otherUncached.count).toBe(1);
        expect(ids(otherUncached)).toEqual([otherKey.id]);
      });

      it('stores a cached list in Redis with an expiry', async () => {
        const ttlDto: AuthDto = {
          email: 'cache-ttl@mailinator.com',
          password: 'qwerty1!',
        };
        const userId: number = await signUpAndIn(ttlDto, 'cacheTtl');
        const cache = app.get<Cache>(CACHE_MANAGER);
        const path = '/access-key';

        // User ids repeat after the database is cleaned, and Redis may still hold
        // entries of an earlier user with this id. Start a new generation, so the
        // only list entry under it is the one the request below writes.
        await clearPVUserCache(cache, userId, path);
        await getList('cacheTtl');

        const generation = await cache.get<string>(
          buildPVCacheGenerationKey(userId, path),
        );
        expect(generation).toBeTruthy();
        const cacheKey = buildPVCacheKey(userId, path, generation);

        // The first store is the Redis one (see app.module.ts)
        const redisStore = cache.stores[0].store as { client: RedisKeysClient };
        const client = redisStore.client;
        const redisKeys: string[] = [];
        for await (const batch of client.scanIterator({
          MATCH: `*${cacheKey}`,
          COUNT: 1000,
        })) {
          redisKeys.push(...(Array.isArray(batch) ? batch : [batch]));
        }
        expect(redisKeys.length).toBeGreaterThan(0);

        // PTTL is -1 for a key with no expiry and -2 for a missing key
        for (const key of redisKeys) {
          const ttl = await client.pTTL(key);
          expect(Number.isFinite(ttl)).toBe(true);
          expect(ttl).toBeGreaterThan(0);
        }
      });
    });
  });

  describe('Order', () => {
    const orderDto1 = CreateOrderDtoStub();
    const orderDto2 = CreateOrderDtoStub();
    // Create teh order stubs to use against the response
    const order1 = OrderStub(1, orderDto1);
    const order2 = OrderStub(1, orderDto2);

    it('create orders', () => {
      return Promise.all([
        pactum
          .spec()
          .post('/order')
          .withBearerToken('$S{accessToken}')
          .withBody(orderDto1)
          .expectStatus(HttpStatus.CREATED)
          .expectJsonLike({
            orderId: order1.orderId,
            status: order1.status,
            symbol: order1.symbol,
            type: order1.type,
            side: order1.side,
            // All decimal amounts are serialized to strings
            // toString() is used to trim leading zeros
            price: order1.price.toString(),
            filled: order1.filled.toString(),
            cost: order1.cost.toString(),
            fee: order1.fee.toString(),
            currency: order1.currency,
            base: order1.base,
            quote: order1.quote,
            userId: '$S{userId}',
          })
          .stores('orderId1', 'id'),
        pactum
          .spec()
          .post('/order')
          .withBearerToken('$S{accessToken}')
          .withBody(orderDto2)
          .expectStatus(HttpStatus.CREATED)
          .expectJsonLike({
            orderId: order2.orderId,
            status: order2.status,
            symbol: order2.symbol,
            type: order2.type,
            side: order2.side,
            // All decimal amounts are serialized to strings
            price: order2.price.toString(),
            filled: order2.filled.toString(),
            cost: order2.cost.toString(),
            fee: order2.fee.toString(),
            currency: order2.currency,
            base: order2.base,
            quote: order2.quote,
            userId: '$S{userId}',
          })
          .stores('orderId2', 'id'),
      ]);
    });
    it('update order', () => {
      const {
        filled: newFilled,
        price: newPrice,
        cost: expectedCost,
      } = calculateOrderAmounts(getRandomAmount(10), getRandomAmount(100));
      const newSymbol = 'ETH/EUR';
      const {
        base: newBase,
        quote: newQuote,
        currency: newCurrency,
      } = getTickerSymbols(newSymbol);
      return pactum
        .spec()
        .patch('/order/{id}')
        .withPathParams('id', '$S{orderId1}')
        .withBearerToken('$S{accessToken}')
        .withBody({
          price: newPrice,
          filled: newFilled,
          symbol: newSymbol,
        })
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({
          orderId: order1.orderId,
          status: order1.status,
          symbol: newSymbol,
          type: order1.type,
          side: order1.side,
          // All decimal amounts are serialized to strings
          price: newPrice.toString(),
          filled: newFilled.toString(),
          cost: expectedCost.toString(),
          fee: order1.fee.toString(),
          currency: newCurrency,
          base: newBase,
          quote: newQuote,
          userId: '$S{userId}',
        });
    });
    it('get all orders', () => {
      return pactum
        .spec()
        .get('/order')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({
          count: 2,
          hasMore: false,
        })
        .expectBodyContains('$S{orderId1}')
        .expectBodyContains('$S{orderId2}');
    });
    it('lists the orders by their own time, the newest first, and pages through those of one time', async () => {
      const dto = {
        email: 'order-list@mailinator.com',
        password: 'qwerty1!',
      };
      await pactum
        .spec()
        .post('/auth/signup')
        .withBody(dto)
        .expectStatus(HttpStatus.CREATED);
      await pactum
        .spec()
        .post('/auth/signin')
        .withBody(dto)
        .expectStatus(HttpStatus.OK)
        .stores('orderListToken', 'access_token');
      const { id: userId } = await prisma.user.findUniqueOrThrow({
        where: { email: dto.email },
      });
      // Not in the order of their times
      for (const [orderId, time] of [
        ['SAME-1', '2024-01-02T00:00:00Z'],
        ['NEWEST', '2024-01-03T00:00:00Z'],
        ['OLDEST', '2024-01-01T00:00:00Z'],
        ['SAME-2', '2024-01-02T00:00:00Z'],
        ['SAME-3', '2024-01-02T00:00:00Z'],
      ]) {
        const datetime = new Date(time);
        await prisma.order.create({
          data: OrderDtoMappers.toCreateOrderDbDto(userId, {
            ...CreateOrderDtoStub(),
            orderId,
            datetime,
            timestamp: datetime.getTime(),
          }),
        });
      }

      const listed: string[] = [];
      for (const offset of [0, 1, 2, 3, 4]) {
        const { data } = await pactum
          .spec()
          .get('/order')
          .withQueryParams({ limit: 1, offset })
          .withBearerToken('$S{orderListToken}')
          .expectStatus(HttpStatus.OK)
          .returns('res.body');
        listed.push(...data.map((o: { orderId: string }) => o.orderId));
      }

      expect(listed).toEqual([
        'NEWEST',
        'SAME-3',
        'SAME-2',
        'SAME-1',
        'OLDEST',
      ]);
    });
    it('delete order by Id', async () => {
      await pactum
        .spec()
        .delete('/order/$S{orderId2}')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.NO_CONTENT);

      return pactum
        .spec()
        .get('/order')
        .withBearerToken('$S{accessToken}')
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({
          count: 1,
          hasMore: false,
        })
        .expectBodyContains('$S{orderId1}');
    });

    // AccessKeyOwnerGuard on POST /order/sync must refuse a key the user
    // deleted exactly as it refuses a key that does not exist.
    describe('sync access key guard', () => {
      let syncOrdersSpy: jest.SpyInstance;

      beforeEach(() => {
        // The sync itself would call the exchange: stub it, so only the guard
        // runs for real. The prototype is spied on because the controller's
        // OrderService instance is the one of OrderModule.
        syncOrdersSpy = jest
          .spyOn(OrderService.prototype, 'syncOrders')
          .mockImplementation(async (...args) => {
            const claimJob = args[5];
            await claimJob(new Date());
            return async () => undefined;
          });
      });
      afterEach(async () => {
        await syncJobs.waitForJobs();
        syncOrdersSpy.mockRestore();
      });

      const sync = (accessKeyId: number) =>
        pactum
          .spec()
          .post('/order/sync')
          .withBearerToken('$S{accessToken}')
          .withBody({ accessKeyId, syncMode: SyncMode.RECENT });

      it("refuses the user's deleted key like an unknown key and lets a live key through", async () => {
        const userId: number = await pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.OK)
          .returns('id');
        const liveKey = await prisma.accessKey.create({
          data: AccessKeyStub(userId),
        });
        const deletedKey = await prisma.accessKey.create({
          data: AccessKeyStub(userId),
        });

        // The user deletes the key through the app
        await pactum
          .spec()
          .delete('/access-key/{id}')
          .withPathParams('id', deletedKey.id)
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.NO_CONTENT);
        const stored = await prisma.accessKey.findUnique({
          where: { id: deletedKey.id },
        });
        expect(stored?.isDeleted).toBe(true);

        // A key id that does not exist
        const lastKey = await prisma.accessKey.findFirst({
          orderBy: { id: 'desc' },
        });
        const unknownKeyId = (lastKey?.id ?? 0) + 1000;

        const unknownRes = await sync(unknownKeyId)
          .expectStatus(HttpStatus.UNAUTHORIZED)
          .returns('res.body');
        expect(unknownRes.message).toBe('Invalid access key');

        const deletedRes = await sync(deletedKey.id)
          .expectStatus(HttpStatus.UNAUTHORIZED)
          .returns('res.body');
        expect(deletedRes).toEqual(unknownRes);

        // A live key passes the guard and reaches the (stubbed) sync
        await sync(liveKey.id)
          .expectStatus(HttpStatus.ACCEPTED)
          .expectJsonSchema({ type: 'object', required: ['jobId'] });
        expect(syncOrdersSpy).toHaveBeenCalledTimes(1);
        expect(syncOrdersSpy.mock.calls[0][1]).toMatchObject({
          id: liveKey.id,
          // The exchange client is built with the key's real user id
          userId,
        });
      });

      // The body is validated by SyncOrdersDto: a bad value answers 400 with
      // the usual validation error body, and the sync is not called
      it.each([
        ['syncMode', { syncMode: 'SOMETIMES' }],
        ['syncMode', { syncMode: undefined }],
        ['startDate', { syncMode: SyncMode.RECENT, startDate: 'not-a-date' }],
        ['endDate', { syncMode: SyncMode.RECENT, endDate: 'not-a-date' }],
        ['startDate', { syncMode: SyncMode.RANGE, endDate: '2024-01-01' }],
        ['endDate', { syncMode: SyncMode.RANGE, startDate: '2024-01-01' }],
      ])(
        'answers 400 naming %s for the body %j',
        async (field, body: Record<string, unknown>) => {
          const userId: number = await pactum
            .spec()
            .get('/user/me')
            .withBearerToken('$S{accessToken}')
            .expectStatus(HttpStatus.OK)
            .returns('id');
          const key = await prisma.accessKey.create({
            data: AccessKeyStub(userId),
          });

          const res = await pactum
            .spec()
            .post('/order/sync')
            .withBearerToken('$S{accessToken}')
            .withBody({ accessKeyId: key.id, ...body })
            .expectStatus(HttpStatus.BAD_REQUEST)
            .returns('res.body');

          expect(res.message).toEqual([
            { field, error: expect.arrayContaining([expect.any(String)]) },
          ]);
          expect(syncOrdersSpy).not.toHaveBeenCalled();
        },
      );

      it('passes a valid RANGE body to the sync as dates', async () => {
        const userId: number = await pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.OK)
          .returns('id');
        const key = await prisma.accessKey.create({
          data: AccessKeyStub(userId),
        });

        await pactum
          .spec()
          .post('/order/sync')
          .withBearerToken('$S{accessToken}')
          .withBody({
            accessKeyId: String(key.id),
            syncMode: SyncMode.RANGE,
            startDate: '2024-01-01',
            endDate: '2024-02-01T12:00:00.000Z',
          })
          .expectStatus(HttpStatus.ACCEPTED);

        expect(syncOrdersSpy).toHaveBeenCalledTimes(1);
        const [calledUserId, calledKey, syncMode, startDate, endDate] =
          syncOrdersSpy.mock.calls[0];
        expect(calledUserId).toBe(userId);
        expect(calledKey).toMatchObject({ id: key.id });
        expect(syncMode).toBe(SyncMode.RANGE);
        expect(startDate).toEqual(new Date('2024-01-01'));
        expect(endDate).toEqual(new Date('2024-02-01T12:00:00.000Z'));
      });

      it('passes a RANGE end date without a time as the end of that day', async () => {
        const userId: number = await pactum
          .spec()
          .get('/user/me')
          .withBearerToken('$S{accessToken}')
          .expectStatus(HttpStatus.OK)
          .returns('id');
        const key = await prisma.accessKey.create({
          data: AccessKeyStub(userId),
        });

        await pactum
          .spec()
          .post('/order/sync')
          .withBearerToken('$S{accessToken}')
          .withBody({
            accessKeyId: String(key.id),
            syncMode: SyncMode.RANGE,
            startDate: '2024-01-01',
            endDate: '2024-02-01',
          })
          .expectStatus(HttpStatus.ACCEPTED);

        const [, , , startDate, endDate] = syncOrdersSpy.mock.calls.at(-1);
        expect(startDate).toEqual(new Date('2024-01-01T00:00:00.000Z'));
        expect(endDate).toEqual(new Date('2024-02-01T23:59:59.999Z'));
      });
    });

    // An exchange order id is unique per user and exchange, not across users: the
    // sync of one user must save orders another user already stored with the same ids.
    describe('sync orders shared with another user', () => {
      let exchangeSyncSpy: jest.SpyInstance;
      let keyCheckSpy: jest.SpyInstance;
      // Exchange orders as ccxt returns them, with what the mapper needs
      const exchangeOrders = ['A', 'B'].map((suffix, i) => ({
        ...ccxtOrderStatic,
        id: `E2E-SHARED-${suffix}-${Date.now()}`,
        timestamp: ccxtOrderStatic.timestamp + i * 1000,
        datetime: new Date(ccxtOrderStatic.timestamp + i * 1000).toISOString(),
      }));
      const exchangeOrderIds = exchangeOrders.map((o) => o.id);

      beforeEach(() => {
        // Only the exchange client is stubbed: no network call, the real
        // OrderService runs against the database
        keyCheckSpy = jest
          .spyOn(KrakenExchange.prototype, 'validateCredentials')
          .mockResolvedValue({ status: 'accepted' });
        exchangeSyncSpy = jest
          .spyOn(KrakenExchange.prototype, 'withSyncSession')
          .mockImplementation(syncSessionOf(exchangeOrders));
      });
      afterEach(async () => {
        await syncJobs.waitForJobs();
        exchangeSyncSpy.mockRestore();
        keyCheckSpy.mockRestore();
      });

      async function signUpAndIn(dto: AuthDto, prefix: string) {
        await pactum
          .spec()
          .post('/auth/signup')
          .withBody(dto)
          .expectStatus(HttpStatus.CREATED);
        await pactum
          .spec()
          .post('/auth/signin')
          .withBody(dto)
          .expectStatus(HttpStatus.OK)
          .stores(`${prefix}Token`, 'access_token');
        return pactum
          .spec()
          .get('/user/me')
          .withBearerToken(`$S{${prefix}Token}`)
          .expectStatus(HttpStatus.OK)
          .returns('id');
      }

      const postSync = (prefix: string, accessKeyId: number) =>
        pactum
          .spec()
          .post('/order/sync')
          .withBearerToken(`$S{${prefix}Token}`)
          .withBody({ accessKeyId, syncMode: SyncMode.ALL });

      // A whole sync: the job, once it has ended
      const sync = async (prefix: string, accessKeyId: number) => {
        const { jobId } = await postSync(prefix, accessKeyId)
          .expectStatus(HttpStatus.ACCEPTED)
          .returns('res.body');
        const job = await syncResult(`$S{${prefix}Token}`, jobId);
        expect(job.state).toBe('DONE');
        return job;
      };

      // Stub the fetch with one that waits for the test to open the gate before its page
      const gateExchange = () => {
        let open: () => void;
        const opened = new Promise<void>((resolve) => (open = resolve));
        exchangeSyncSpy.mockImplementation(
          syncSession(async function* () {
            await opened;
            yield orderRows(exchangeOrders);
          }),
        );
        return open;
      };

      const storedOrderIds = async (userId: number) =>
        (
          await prisma.order.findMany({
            where: { userId, orderId: { in: exchangeOrderIds } },
            select: { orderId: true },
          })
        )
          .map((o) => o.orderId)
          .sort();

      it("saves the user's orders when another user holds the same exchange order ids, and only once", async () => {
        const otherUserId: number = await signUpAndIn(
          { email: 'sync-shared-other@mailinator.com', password: 'qwerty1!' },
          'syncSharedOther',
        );
        const userId: number = await signUpAndIn(
          { email: 'sync-shared-user@mailinator.com', password: 'qwerty1!' },
          'syncSharedUser',
        );

        // The other user already stored the same exchange orders
        const otherKey = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(otherUserId),
        });
        await prisma.order.createMany({
          data: exchangeOrders.map((o) =>
            OrderDtoMappers.ccxtToCreateOrderDbDto(otherUserId, otherKey, o),
          ),
        });
        expect(await storedOrderIds(otherUserId)).toEqual(
          [...exchangeOrderIds].sort(),
        );

        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });

        // First sync: both orders are saved for this user
        const first = await sync('syncSharedUser', key.id);
        expect(exchangeSyncSpy).toHaveBeenCalledTimes(1);
        expect(first.skippedCount).toBe(0);
        expect(first.savedCount).toBe(exchangeOrders.length);
        expect(await storedOrderIds(userId)).toEqual(
          [...exchangeOrderIds].sort(),
        );
        const listed = await pactum
          .spec()
          .get('/order')
          .withBearerToken('$S{syncSharedUserToken}')
          .expectStatus(HttpStatus.OK)
          .returns('res.body');
        expect(listed.count).toBe(exchangeOrders.length);
        expect(
          listed.data.map((o: { orderId: string }) => o.orderId).sort(),
        ).toEqual([...exchangeOrderIds].sort());

        // Second sync: the orders are reported skipped and stored once each
        const second = await sync('syncSharedUser', key.id);
        expect(second.savedCount).toBe(0);
        expect(second.skippedCount).toBe(exchangeOrders.length);
        expect(await storedOrderIds(userId)).toEqual(
          [...exchangeOrderIds].sort(),
        );

        // The other user's orders are untouched
        expect(await storedOrderIds(otherUserId)).toEqual(
          [...exchangeOrderIds].sort(),
        );
      });

      it('answers 202 before the orders arrive, and gives the job from RUNNING to DONE to its user only', async () => {
        const userId: number = await signUpAndIn(
          { email: 'sync-job-user@mailinator.com', password: 'qwerty1!' },
          'syncJobUser',
        );
        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const open = gateExchange();
        const getJob = (token: string, jobId: number | string) =>
          pactum
            .spec()
            .get('/order/sync/{jobId}')
            .withPathParams('jobId', jobId)
            .withBearerToken(token);

        try {
          const { jobId } = await postSync('syncJobUser', key.id)
            .expectStatus(HttpStatus.ACCEPTED)
            .returns('res.body');

          await getJob('$S{syncJobUserToken}', jobId)
            .expectStatus(HttpStatus.OK)
            .expectJsonLike({
              jobId,
              state: 'RUNNING',
              endedAt: null,
              savedCount: 0,
            });
          expect(await storedOrderIds(userId)).toEqual([]);

          open();
          const job = await syncResult('$S{syncJobUserToken}', jobId);
          expect(job).toEqual({
            jobId,
            state: 'DONE',
            startedAt: expect.any(String),
            endedAt: expect.any(String),
            part: null,
            pagesRead: 1,
            savedCount: exchangeOrders.length,
            skippedCount: 0,
            savedTradeCount: 0,
            skippedTradeCount: 0,
            marginTradeCount: 0,
            savedLedgerCount: 0,
            skippedLedgerCount: 0,
            notSaved: [],
            message: null,
          });
          expect(await storedOrderIds(userId)).toEqual(
            [...exchangeOrderIds].sort(),
          );

          // Another user's job, an unknown one, and ids that cannot be one
          await getJob('$S{accessToken}', jobId).expectStatus(
            HttpStatus.NOT_FOUND,
          );
          for (const id of [jobId + 1000, 'abc', '2147483648']) {
            await getJob('$S{syncJobUserToken}', id).expectStatus(
              HttpStatus.NOT_FOUND,
            );
          }
        } finally {
          open();
        }
      });

      it('starts one of two simultaneous syncs of a key, and answers 409 with its job id to the other', async () => {
        const userId: number = await signUpAndIn(
          { email: 'sync-twice-user@mailinator.com', password: 'qwerty1!' },
          'syncTwiceUser',
        );
        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const open = gateExchange();

        try {
          const answers = await Promise.all(
            [1, 2].map(() =>
              postSync('syncTwiceUser', key.id).returns(({ res }) => ({
                status: res.statusCode,
                body: res.body as { jobId: number },
              })),
            ),
          );
          const [started, refused] = answers.sort(
            (a, b) => a.status - b.status,
          );

          expect(started).toEqual({
            status: HttpStatus.ACCEPTED,
            body: { jobId: expect.any(Number) },
          });
          expect(refused).toEqual({
            status: HttpStatus.CONFLICT,
            body: {
              statusCode: HttpStatus.CONFLICT,
              error: 'Conflict',
              message: 'A sync of this access key is already running.',
              jobId: started.body.jobId,
            },
          });
          expect(keyCheckSpy).toHaveBeenCalledTimes(1);

          open();
          const job = await syncResult(
            '$S{syncTwiceUserToken}',
            started.body.jobId,
          );
          expect(job.state).toBe('DONE');
        } finally {
          open();
        }
      });

      it('builds the exchange client with the original secret of a key created through the API', async () => {
        await signUpAndIn(
          { email: 'sync-secret-user@mailinator.com', password: 'qwerty1!' },
          'syncSecretUser',
        );
        const secret = 'e2e-original-kraken-secret';
        const validateSpy = jest
          .spyOn(accessKeyService, 'validateApiCredentials')
          .mockResolvedValue();
        let created: { id: number };
        try {
          created = await pactum
            .spec()
            .post('/access-key')
            .withBearerToken('$S{syncSecretUserToken}')
            .withBody(CreateAccessKeyDtoStub('e2e-kraken-key', secret))
            .expectStatus(HttpStatus.CREATED)
            .returns('res.body');
        } finally {
          validateSpy.mockRestore();
        }

        const stored = await prisma.accessKey.findUnique({
          where: { id: created.id },
        });
        expect(stored.secret).not.toEqual(secret);

        // The exchange client the sync builds: read the secret it was given
        const secretsSeen: string[] = [];
        exchangeSyncSpy.mockImplementation(async function (
          this: KrakenExchange,
        ) {
          secretsSeen.push(
            (this as unknown as { apiSecret: string }).apiSecret,
          );
        });

        const body = await sync('syncSecretUser', created.id);
        expect(secretsSeen).toEqual([secret]);
        expect(JSON.stringify(body)).not.toContain(secret);
        expect(JSON.stringify(body)).not.toContain(stored.secret);
      });

      it('saves an order without a fee and leaves out an order whose status has no match', async () => {
        const userId: number = await signUpAndIn(
          { email: 'sync-odd-user@mailinator.com', password: 'qwerty1!' },
          'syncOddUser',
        );
        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const noFeeOrder = {
          ...ccxtOrderStatic,
          id: `E2E-NO-FEE-${Date.now()}`,
          fee: undefined,
        };
        const rejectedOrder = {
          ...ccxtOrderStatic,
          id: `E2E-REJECTED-${Date.now()}`,
          status: 'rejected',
        };
        exchangeSyncSpy.mockImplementation(
          syncSessionOf([noFeeOrder, rejectedOrder]),
        );

        const body = await sync('syncOddUser', key.id);

        expect(body.savedCount).toBe(1);
        expect(body.notSaved).toEqual([
          { orderId: rejectedOrder.id, reason: expect.any(String) },
        ]);
        const stored = await prisma.order.findMany({
          where: { userId },
          select: { orderId: true, fee: true, status: true },
        });
        expect(stored).toEqual([
          { orderId: noFeeOrder.id, fee: null, status: 'CLOSED' },
        ]);
      });

      it('stores a cancelled order with no fill as filled 0, and succeeds when no order can be stored', async () => {
        const userId: number = await signUpAndIn(
          { email: 'sync-cancelled-user@mailinator.com', password: 'qwerty1!' },
          'syncCancelledUser',
        );
        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const cancelledLimit = {
          ...ccxtOrderStatic,
          id: `E2E-CANCELLED-LIMIT-${Date.now()}`,
          status: 'canceled',
          filled: 0,
          cost: 0,
          average: undefined,
        };
        const cancelledMarket = {
          ...cancelledLimit,
          id: `E2E-CANCELLED-MARKET-${Date.now()}`,
          type: 'market',
          price: undefined,
          cost: undefined,
        };

        exchangeSyncSpy.mockImplementation(syncSessionOf([cancelledMarket]));
        const none = await sync('syncCancelledUser', key.id);
        expect(none).toMatchObject({ savedCount: 0, skippedCount: 0 });

        exchangeSyncSpy.mockImplementation(
          syncSessionOf([cancelledMarket, cancelledLimit]),
        );
        const one = await sync('syncCancelledUser', key.id);
        expect(one.savedCount).toBe(1);

        const stored = await prisma.order.findMany({ where: { userId } });
        expect(
          stored.map(({ orderId, status, filled, price, cost }) => ({
            orderId,
            status,
            filled: filled.toNumber(),
            price: price.toNumber(),
            cost: cost.toNumber(),
          })),
        ).toEqual([
          {
            orderId: cancelledLimit.id,
            status: 'CANCELED',
            filled: 0,
            price: cancelledLimit.price,
            cost: 0,
          },
        ]);
      });

      it('answers a key whose stored secret cannot be read with an HTTP error that does not carry it', async () => {
        const userId: number = await signUpAndIn(
          { email: 'sync-plain-user@mailinator.com', password: 'qwerty1!' },
          'syncPlainUser',
        );
        // A secret stored as plain text, as before encryption
        const plainKey = await prisma.accessKey.create({
          data: AccessKeyStub(userId),
        });

        const res = await pactum
          .spec()
          .post('/order/sync')
          .withBearerToken('$S{syncPlainUserToken}')
          .withBody({ accessKeyId: plainKey.id, syncMode: SyncMode.ALL })
          .expectStatus(HttpStatus.INTERNAL_SERVER_ERROR)
          .returns(({ res }) => res);
        expect(exchangeSyncSpy).not.toHaveBeenCalled();
        expect(res.body.message).toMatch(/cannot be read/);
        expect(res.text ?? JSON.stringify(res.body)).not.toContain(
          plainKey.secret,
        );
      });

      it('still refuses a manual order with an exchange order id the user already has', async () => {
        await signUpAndIn(
          { email: 'sync-shared-manual@mailinator.com', password: 'qwerty1!' },
          'syncSharedManual',
        );
        const dto = CreateOrderDtoStub();
        await pactum
          .spec()
          .post('/order')
          .withBearerToken('$S{syncSharedManualToken}')
          .withBody(dto)
          .expectStatus(HttpStatus.CREATED);
        await pactum
          .spec()
          .post('/order')
          .withBearerToken('$S{syncSharedManualToken}')
          .withBody(dto)
          .expectStatus(HttpStatus.BAD_REQUEST)
          .expectJsonLike({
            message: [{ field: 'orderId', error: ['orderId already exists'] }],
          });
      });

      describe('the exchange of an order', () => {
        const orderIdTaken = {
          message: [{ field: 'orderId', error: ['orderId already exists'] }],
        };
        const post = (prefix: string, dto: object) =>
          pactum
            .spec()
            .post('/order')
            .withBearerToken(`$S{${prefix}Token}`)
            .withBody(dto);
        const patch = (prefix: string, id: number, dto: object) =>
          pactum
            .spec()
            .patch(`/order/${id}`)
            .withBearerToken(`$S{${prefix}Token}`)
            .withBody(dto);
        const addKey = (userId: number, exchange: ExchangeNameEnum) =>
          prisma.accessKey.create({
            data: { ...encryptedAccessKeyStub(userId), exchange },
          });
        const ordersOf = (userId: number) =>
          prisma.order.findMany({
            where: { userId },
            select: { orderId: true, exchange: true, accessKeyId: true },
            orderBy: { id: 'asc' },
          });

        it('refuses the order id of another order entered by hand, for a new order and a changed one', async () => {
          const userId = await signUpAndIn(
            { email: 'by-hand-user@mailinator.com', password: 'qwerty1!' },
            'byHandUser',
          );
          const first = CreateOrderDtoStub();
          const second = CreateOrderDtoStub();
          // The exchange is not for the client to set
          await post('byHandUser', {
            ...first,
            exchange: ExchangeNameEnum.KRAKEN,
          }).expectStatus(HttpStatus.CREATED);
          const secondId: number = await post('byHandUser', second)
            .expectStatus(HttpStatus.CREATED)
            .returns('id');

          await post('byHandUser', first)
            .expectStatus(HttpStatus.BAD_REQUEST)
            .expectJsonLike(orderIdTaken);
          await patch('byHandUser', secondId, { orderId: first.orderId })
            .expectStatus(HttpStatus.BAD_REQUEST)
            .expectJsonLike(orderIdTaken);

          expect(await ordersOf(userId)).toEqual(
            [first, second].map(({ orderId }) => ({
              orderId,
              exchange: null,
              accessKeyId: null,
            })),
          );
        });

        it('takes any number of orders entered by hand without an order id', async () => {
          const userId = await signUpAndIn(
            { email: 'no-id-user@mailinator.com', password: 'qwerty1!' },
            'noIdUser',
          );
          for (let i = 0; i < 2; i++) {
            await post('noIdUser', {
              ...CreateOrderDtoStub(),
              orderId: undefined,
            }).expectStatus(HttpStatus.CREATED);
          }
          expect((await ordersOf(userId)).map((o) => o.orderId)).toEqual([
            null,
            null,
          ]);
        });

        it('refuses to give a synced order the id of another one of the same exchange', async () => {
          const userId = await signUpAndIn(
            { email: 'synced-user@mailinator.com', password: 'qwerty1!' },
            'syncedUser',
          );
          const key = await addKey(userId, ExchangeNameEnum.KRAKEN);
          await sync('syncedUser', key.id);
          const synced = await prisma.order.findFirst({
            where: { userId, orderId: exchangeOrderIds[1] },
          });

          await patch('syncedUser', synced.id, { orderId: exchangeOrderIds[0] })
            .expectStatus(HttpStatus.BAD_REQUEST)
            .expectJsonLike(orderIdTaken);

          expect(await storedOrderIds(userId)).toEqual(
            [...exchangeOrderIds].sort(),
          );
        });

        it('skips an order that the user entered by hand, and counts an id stored twice once', async () => {
          const userId = await signUpAndIn(
            { email: 'skip-by-hand@mailinator.com', password: 'qwerty1!' },
            'skipByHand',
          );
          const key = await addKey(userId, ExchangeNameEnum.KRAKEN);
          const [byHand, other] = exchangeOrderIds;
          await post('skipByHand', {
            ...CreateOrderDtoStub(),
            orderId: byHand,
          }).expectStatus(HttpStatus.CREATED);

          const first = await sync('skipByHand', key.id);
          expect(first).toMatchObject({ savedCount: 1, skippedCount: 1 });
          expect(await ordersOf(userId)).toEqual([
            { orderId: byHand, exchange: null, accessKeyId: null },
            {
              orderId: other,
              exchange: ExchangeNameEnum.KRAKEN,
              accessKeyId: key.id,
            },
          ]);

          // The synced order entered by hand too: its id is now stored twice
          await post('skipByHand', {
            ...CreateOrderDtoStub(),
            orderId: other,
          }).expectStatus(HttpStatus.CREATED);
          const second = await sync('skipByHand', key.id);
          expect(second).toMatchObject({ savedCount: 0, skippedCount: 2 });
          expect((await ordersOf(userId)).map((o) => o.orderId)).toEqual([
            byHand,
            other,
            other,
          ]);
        });

        it('saves an order whose id the user already has from another exchange', async () => {
          const userId = await signUpAndIn(
            { email: 'two-exchanges@mailinator.com', password: 'qwerty1!' },
            'twoExchanges',
          );
          const bitstampKey = await addKey(userId, ExchangeNameEnum.BITSTAMP);
          await prisma.order.createMany({
            data: exchangeOrders.map((o) =>
              OrderDtoMappers.ccxtToCreateOrderDbDto(userId, bitstampKey, o),
            ),
          });
          const krakenKey = await addKey(userId, ExchangeNameEnum.KRAKEN);

          const job = await sync('twoExchanges', krakenKey.id);

          expect(job.skippedCount).toBe(0);
          expect(job.savedCount).toBe(exchangeOrders.length);
          expect((await ordersOf(userId)).map((o) => o.exchange)).toEqual([
            ExchangeNameEnum.BITSTAMP,
            ExchangeNameEnum.BITSTAMP,
            ExchangeNameEnum.KRAKEN,
            ExchangeNameEnum.KRAKEN,
          ]);
        });
      });

      it('keeps orders, trades, transfers and ledger rows when the row of their key is deleted, without its jobs, and deletes all with the user', async () => {
        const userId = await signUpAndIn(
          { email: 'delete-key-row@mailinator.com', password: 'qwerty1!' },
          'deleteKeyRow',
        );
        const key = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const owner = {
          userId,
          accessKeyId: key.id,
          exchange: key.exchange,
          datetime: new Date(),
        };
        await prisma.order.create({
          data: OrderDtoMappers.ccxtToCreateOrderDbDto(
            userId,
            key,
            exchangeOrders[0],
          ),
        });
        const coin = '1MBABYDOGE';
        const amount = new Prisma.Decimal(
          '123456789012345678.123456789012345678',
        );
        const trade = await prisma.trade.create({
          data: {
            ...owner,
            tradeId: 'trade-1',
            symbol: `${coin}/${coin}`,
            base: coin,
            quote: coin,
            side: 'BUY',
            price: amount,
            amount,
            cost: amount,
            source: 'TRADES',
          },
        });
        const transfer = await prisma.transfer.create({
          data: {
            ...owner,
            transferId: 'transfer-1',
            kind: 'WITHDRAWAL',
            currency: coin,
            exchangeCurrency: coin,
            amount: amount.negated(),
          },
        });
        await prisma.ledgerEntry.create({
          data: {
            ...owner,
            ledgerId: 'ledger-1',
            currency: coin,
            exchangeCurrency: coin,
            amount,
            rawData: {},
            isBuilt: true,
            builtTradeId: trade.id,
            builtTransferId: transfer.id,
          },
        });
        // A second key, whose job and progress must stay
        const otherKey = await prisma.accessKey.create({
          data: encryptedAccessKeyStub(userId),
        });
        const [job, otherJob] = await Promise.all(
          [key, otherKey].map(({ id }) =>
            prisma.orderSyncJob.create({
              data: {
                userId,
                accessKeyId: id,
                progress: {
                  create: {
                    part: 'LEDGER',
                    periodStart: new Date(0),
                    periodEnd: new Date(),
                  },
                },
              },
            }),
          ),
        );
        const jobIds = [job.id, otherJob.id];
        const syncs = async () => [
          (
            await prisma.orderSyncJob.findMany({
              where: { id: { in: jobIds } },
            })
          ).map(({ id }) => id),
          (
            await prisma.syncProgress.findMany({
              where: { jobId: { in: jobIds } },
            })
          ).map(({ jobId }) => jobId),
        ];
        const rows = async () => {
          const args = {
            where: { userId },
            select: { accessKeyId: true, exchange: true },
          };
          return [
            await prisma.order.findMany(args),
            await prisma.trade.findMany(args),
            await prisma.transfer.findMany(args),
            await prisma.ledgerEntry.findMany(args),
          ];
        };
        const { exchange } = key;

        await prisma.accessKey.delete({ where: { id: key.id } });
        const kept = [{ accessKeyId: null, exchange }];
        expect(await rows()).toEqual([kept, kept, kept, kept]);
        expect(await syncs()).toEqual([[otherJob.id], [otherJob.id]]);
        const storedTrade = await prisma.trade.findFirst({ where: { userId } });
        expect(storedTrade.amount.equals(amount)).toBe(true);

        // The mark stays when what the row was built into goes: the links do not say it
        const ledgerRow = () =>
          prisma.ledgerEntry.findFirst({ where: { userId } });
        expect(await ledgerRow()).toMatchObject({
          builtTradeId: trade.id,
          builtTransferId: transfer.id,
        });
        await prisma.trade.delete({ where: { id: trade.id } });
        await prisma.transfer.delete({ where: { id: transfer.id } });
        expect(await ledgerRow()).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
          builtTransferId: null,
        });
        // Back again, so that something is there to be deleted with the user
        await prisma.trade.create({
          data: { ...storedTrade, rawData: undefined },
        });
        await prisma.transfer.create({
          data: { ...transfer, accessKeyId: null, rawData: undefined },
        });

        await prisma.user.delete({ where: { id: userId } });
        expect(await rows()).toEqual([[], [], [], []]);
        expect(await syncs()).toEqual([[], []]);
      });
    });
  });
});
