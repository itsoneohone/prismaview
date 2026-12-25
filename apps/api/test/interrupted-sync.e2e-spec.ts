import * as argon from 'argon2';
import * as pactum from 'pactum';
import { of } from 'rxjs';
import { CommandFactory } from 'nest-commander';
import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AccessKeyStub } from '@access-key/stubs';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { AppClientModule } from '@app/app.client.module';
import { setupPipes } from '@app/app.config';
import { AppModule } from '@app/app.module';
import { SyncMode } from '@lib/exchange/exchange.base';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import { ccxtOrderStatic } from '@order/stubs';
import { PriceService } from '@price/price.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { assertTestDatabase } from './assert-test-database';

// A job is RUNNING in the database, but no process runs it: the API stopped during the sync.
// The start of the API ends such a job, the start of the command line leaves it alone.
describe('A sync job left running', () => {
  const credentials = {
    email: 'interrupted-sync@mailinator.com',
    password: 'qwerty1!',
  };
  let prisma: PrismaService;
  let accessKeyId: number;
  let jobId: number;

  const storedJob = () =>
    prisma.orderSyncJob.findUniqueOrThrow({ where: { id: jobId } });

  beforeAll(() => {
    const config = new ConfigService();
    assertTestDatabase(config.get<string>('DATABASE_URL'));
    // Not the one of the app, as the job must be there before the app starts
    prisma = new PrismaService(config);
  });

  beforeEach(async () => {
    await prisma.cleanDB();
    const user = await prisma.user.create({
      data: {
        email: credentials.email,
        hash: await argon.hash(credentials.password),
      },
    });
    const stub = AccessKeyStub(user.id);
    const cipher = new SecretCipherService(new ConfigService());
    const accessKey = await prisma.accessKey.create({
      data: { ...stub, secret: cipher.encrypt(stub.secret) },
    });
    accessKeyId = accessKey.id;
    const job = await prisma.orderSyncJob.create({
      data: { userId: user.id, accessKeyId, pagesRead: 2 },
    });
    jobId = job.id;
    expect(job.state).toBe('RUNNING');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('is FAILED once the HTTP app has started, and its key can be synced', async () => {
    // Only the exchange client is stubbed: no network call
    jest
      .spyOn(KrakenExchange.prototype, 'validateCredentials')
      .mockResolvedValue({ status: 'accepted' });
    jest
      .spyOn(KrakenExchange.prototype, 'syncOrders')
      .mockImplementation(() => of([ccxtOrderStatic]));

    // As src/main.ts builds it, without RabbitMQ
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      abortOnError: false,
    });
    const syncJobs = app.get(OrderSyncJobService, { strict: false });
    try {
      setupPipes(app);

      // `listen` does this first. The job must have ended before the app takes a request
      await app.init();
      expect(await storedJob()).toMatchObject({
        state: 'FAILED',
        endedAt: expect.any(Date),
        pagesRead: 2,
        message: 'The app stopped during this sync. Start it again.',
      });

      const port = process.env.APP_PORT;
      await app.listen(port);
      const url = `http://localhost:${port}`;
      const token: string = await pactum
        .spec()
        .post(`${url}/auth/signin`)
        .withBody(credentials)
        .expectStatus(HttpStatus.OK)
        .returns('access_token');
      const newJobId: number = await pactum
        .spec()
        .post(`${url}/order/sync`)
        .withBearerToken(token)
        .withBody({ accessKeyId, syncMode: SyncMode.ALL })
        .expectStatus(HttpStatus.ACCEPTED)
        .returns('jobId');
      await syncJobs.waitForJobs();

      expect(newJobId).not.toBe(jobId);
      await pactum
        .spec()
        .get(`${url}/order/sync/${newJobId}`)
        .withBearerToken(token)
        .expectStatus(HttpStatus.OK)
        .expectJsonLike({ state: 'DONE', savedCount: 1 });
    } finally {
      await app.close();
      await syncJobs.waitForJobs();
      await app.get(PrismaService).$disconnect();
    }
  });

  it('is still RUNNING after a command has run', async () => {
    const fetchPrices = jest
      .spyOn(PriceService.prototype, 'cmdFetchPricesOfMarket')
      .mockResolvedValue(undefined);
    const argv = process.argv;
    process.argv =
      'node cli.ts prices-handler fetch-prices -m BTC/USD -e KRAKEN -s 2026-01-01'.split(
        ' ',
      );

    try {
      // As src/cli.ts does, but a wrong command fails the test instead of ending its process
      await CommandFactory.run(AppClientModule, {
        logger: false,
        abortOnError: false,
        errorHandler: (error) => {
          throw error;
        },
      });
    } finally {
      process.argv = argv;
    }

    expect(fetchPrices).toHaveBeenCalledTimes(1);
    expect(await storedJob()).toMatchObject({
      state: 'RUNNING',
      endedAt: null,
      message: null,
    });
  });
});
