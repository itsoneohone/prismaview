import { readFileSync } from 'fs';
import { join } from 'path';
import * as pactum from 'pactum';
import { Test } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@/generated/prisma/client';
import { INestApplication } from '@nestjs/common';
import { AuthDto } from '@auth/dto';
import { PrismaService } from '@prismaModule/prisma.service';
import { appMetadata } from '@app/app.module';
import { setupPipes } from '@app/app.config';
import { CreateAccessKeyDtoStub } from '@access-key/stubs';
import { CreateOrderDtoStub, OrderStub } from '@order/stubs';
import { getRandomAmount } from '@shared/utils/amounts';
import { AccessKeyService } from '@access-key/access-key.service';
import {
  calculateOrderAmounts,
  getTickerSymbols,
} from 'src/order/common/utils';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';

// The suite empties the database it runs against (see cleanDB below). Refuse
// to run unless DATABASE_URL names a test database, whatever env files are or
// aren't on disk: a missing or partial .env.test would otherwise fall back to
// the development database configured in .env.
function assertTestDatabase(databaseUrl: string | undefined): void {
  let databaseName = '';
  try {
    databaseName = decodeURIComponent(
      new URL(databaseUrl ?? '').pathname.replace(/^\//, ''),
    );
  } catch {
    // Not a parsable URL: databaseName stays empty and the check below fails
  }
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to run the end-to-end suite: DATABASE_URL must name a test ` +
        `database (a name ending in "_test"), got "${databaseName}". ` +
        `The suite deletes every user, access key and order in that database.`,
    );
  }
}

describe('App e2e', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let accessKeyService: AccessKeyService;
  let config: ConfigService;
  let cacheManager: Cache;

  beforeAll(async () => {
    const APP_PORT = process.env.APP_PORT;
    const module = await Test.createTestingModule(appMetadata).compile();
    // Check the value PrismaService connects with, before the app starts
    assertTestDatabase(module.get(ConfigService).get<string>('DATABASE_URL'));
    app = module.createNestApplication();

    prisma = app.get(PrismaService);
    accessKeyService = app.get(AccessKeyService);
    config = app.get(ConfigService);
    cacheManager = app.get<Cache>(CACHE_MANAGER);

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
    // PrismaService has no destroy hook, so disconnect it explicitly
    await prisma?.$disconnect();
  });

  describe('App module', () => {
    it('should be defined', () => {
      expect(app).toBeDefined();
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
    });
  });

  describe('AccessKey', () => {
    let krakenKey;
    let krakenSecret;
    let akDto1;
    let akDto2;
    let validateApiCredentialsSpy;

    beforeAll(() => {
      krakenKey = config.get('KRAKEN_API_KEY');
      krakenSecret = config.get('KRAKEN_SECRET');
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

      // GET /access-key is cached per user (PVCacheInterceptor, key
      // "user-<id>:/access-key") and the app does not yet clear that entry on
      // delete (open ROADMAP item). Drop it so the next GET reads the database.
      await cacheManager.del(
        `user-${pactum.stash.getDataStore()['userId']}:/access-key`,
      );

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
  });
});
