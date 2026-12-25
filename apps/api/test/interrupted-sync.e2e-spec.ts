import * as argon from 'argon2';
import * as pactum from 'pactum';
import { defer, of } from 'rxjs';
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
import {
  ORDER_SYNC_TIMEOUT_SETTING,
  parseOrderSyncTimeout,
} from '@order/order-sync-timeout';
import { ccxtOrderStatic } from '@order/stubs';
import { PriceService } from '@price/price.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { assertTestDatabase } from './assert-test-database';

// How the state of an order sync recovers from a stop of the API, a sync that hangs and a database
// error, against the real database. Only the exchange is stubbed. No test waits for the limit:
// a job is made older by writing its `updatedAt`.
describe('The recovery of an order sync', () => {
  const credentials = {
    email: 'interrupted-sync@mailinator.com',
    password: 'qwerty1!',
  };
  const deadJob = {
    state: 'FAILED',
    endedAt: expect.any(Date),
    message: 'This sync did not finish, and saved no orders. Start it again.',
  };
  const limitMs =
    parseOrderSyncTimeout(process.env[ORDER_SYNC_TIMEOUT_SETTING]) * 1000;
  // Older than the limit, whatever it is set to
  const longAgo = new Date(Date.now() - limitMs - 60_000);
  const url = `http://localhost:${process.env.APP_PORT}`;
  let prisma: PrismaService;
  let userId: number;
  let accessKeyId: number;
  let stopApps: (() => Promise<void>)[];
  let exchangeSync: jest.SpyInstance;

  const storedJob = (id: number) =>
    prisma.orderSyncJob.findUniqueOrThrow({ where: { id } });
  const countOrders = () => prisma.order.count({ where: { userId } });
  // A job that no process runs
  const leaveJobRunning = async (updatedAt: Date) => {
    const job = await prisma.orderSyncJob.create({
      data: { userId, accessKeyId, pagesRead: 2, updatedAt },
    });
    expect(job.state).toBe('RUNNING');
    return job.id;
  };
  const makeOld = (id: number) =>
    prisma.orderSyncJob.update({
      where: { id },
      data: { updatedAt: longAgo },
    });
  const exchangeOrders = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...ccxtOrderStatic,
      id: `E2E-RECOVERY-${i}`,
    }));

  // The HTTP app as src/main.ts builds it, without RabbitMQ
  const startApp = async () => {
    const app = await NestFactory.create<NestExpressApplication>(AppModule, {
      logger: false,
      abortOnError: false,
    });
    const syncJobs = app.get(OrderSyncJobService, { strict: false });
    const appPrisma = app.get(PrismaService);
    stopApps.push(async () => {
      await app.close();
      await syncJobs.waitForJobs();
      await appPrisma.$disconnect();
    });
    setupPipes(app);
    await app.init();
    return { app, syncJobs, prisma: appPrisma };
  };
  const signIn = (): Promise<string> =>
    pactum
      .spec()
      .post(`${url}/auth/signin`)
      .withBody(credentials)
      .expectStatus(HttpStatus.OK)
      .returns('access_token')
      .toss() as unknown as Promise<string>;
  const postSync = (token: string) =>
    pactum
      .spec()
      .post(`${url}/order/sync`)
      .withBearerToken(token)
      .withBody({ accessKeyId, syncMode: SyncMode.ALL });
  const startSync = (token: string): Promise<number> =>
    postSync(token)
      .expectStatus(HttpStatus.ACCEPTED)
      .returns('jobId')
      .toss() as unknown as Promise<number>;
  const getJob = (token: string, jobId: number) =>
    pactum
      .spec()
      .get(`${url}/order/sync/${jobId}`)
      .withBearerToken(token)
      .expectStatus(HttpStatus.OK);

  // Stub the fetch with one that waits until the test opens the gate
  const gateExchange = (orders: object[]) => {
    let open: () => void;
    let readPage: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    exchangeSync.mockImplementation((_from, _to, onPage) =>
      defer(async () => {
        readPage = onPage;
        await opened;
        return orders;
      }),
    );
    // Before the app is closed, which waits for the sync
    stopApps.push(async () => open());
    return { open, readPage: () => readPage() };
  };

  beforeAll(() => {
    const config = new ConfigService();
    assertTestDatabase(config.get<string>('DATABASE_URL'));
    // Not the one of an app, as a job must be there before the app starts
    prisma = new PrismaService(config);
  });

  beforeEach(async () => {
    stopApps = [];
    jest
      .spyOn(KrakenExchange.prototype, 'validateCredentials')
      .mockResolvedValue({ status: 'accepted' });
    exchangeSync = jest
      .spyOn(KrakenExchange.prototype, 'syncOrders')
      .mockImplementation(() => of(exchangeOrders(1)));

    await prisma.cleanDB();
    const user = await prisma.user.create({
      data: {
        email: credentials.email,
        hash: await argon.hash(credentials.password),
      },
    });
    userId = user.id;
    const stub = AccessKeyStub(userId);
    const cipher = new SecretCipherService(new ConfigService());
    const accessKey = await prisma.accessKey.create({
      data: { ...stub, secret: cipher.encrypt(stub.secret) },
    });
    accessKeyId = accessKey.id;
  });

  afterEach(async () => {
    // The last one first: a gate opens before its app is closed
    for (const stop of stopApps.reverse()) {
      await stop();
    }
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  it('replaces a dead job by a new sync of its key, with no restart', async () => {
    const jobId = await leaveJobRunning(longAgo);
    const { app, syncJobs } = await startApp();
    // Nothing is marked at the start itself
    expect(await storedJob(jobId)).toMatchObject({
      state: 'RUNNING',
      endedAt: null,
      message: null,
    });
    await app.listen(process.env.APP_PORT);
    const token = await signIn();

    const newJobId = await startSync(token);
    await syncJobs.waitForJobs();

    expect(newJobId).not.toBe(jobId);
    expect(await storedJob(jobId)).toMatchObject({ ...deadJob, pagesRead: 2 });
    await getJob(token, newJobId).expectJsonLike({
      state: 'DONE',
      savedCount: 1,
    });
    expect(await countOrders()).toBe(1);
  });

  it('leaves a live job alone when a second app starts', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const exchange = gateExchange(exchangeOrders(1));
    const jobId = await startSync(token);
    // The page read moves `updatedAt`, so the job is live again
    await makeOld(jobId);
    exchange.readPage();
    while ((await storedJob(jobId)).pagesRead < 1) {
      // The write is under way
    }

    const second = await startApp();
    expect((await storedJob(jobId)).state).toBe('RUNNING');
    // What the timer of the second app calls
    await second.syncJobs.failDeadJobs();
    expect((await storedJob(jobId)).state).toBe('RUNNING');
    await postSync(token)
      .expectStatus(HttpStatus.CONFLICT)
      .expectJsonLike({ jobId });

    exchange.open();
    await syncJobs.waitForJobs();
    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      savedCount: 1,
    });
  });

  it('saves nothing for a job that was marked as failed while its sync went on', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const exchange = gateExchange(exchangeOrders(3));
    const jobId = await startSync(token);
    await makeOld(jobId);

    await getJob(token, jobId).expectJsonLike({
      state: 'FAILED',
      message: deadJob.message,
    });
    const marked = await storedJob(jobId);
    exchange.open();
    await syncJobs.waitForJobs();

    expect(marked).toMatchObject(deadJob);
    expect(await storedJob(jobId)).toEqual(marked);
    expect(await countOrders()).toBe(0);
  });

  it('does not mark a job while its orders are being saved', async () => {
    const { app, syncJobs, prisma: appPrisma } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const exchange = gateExchange(exchangeOrders(3));
    const jobId = await startSync(token);
    await makeOld(jobId);

    // Start the check when the orders are inserted and nothing is committed yet
    let check: Promise<void>;
    const transaction = appPrisma.$transaction.bind(appPrisma);
    jest.spyOn(appPrisma, '$transaction').mockImplementation(((
      work: (tx: unknown) => Promise<unknown>,
      options: object,
    ) =>
      transaction(async (tx) => {
        const result = await work(tx);
        check = syncJobs.failDeadJobs();
        // Until the database makes the check wait for the row
        for (let waiting = 0; waiting === 0;) {
          [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`;
        }
        return result;
      }, options)) as never);
    exchange.open();
    await syncJobs.waitForJobs();
    await check;

    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      savedCount: 3,
      message: null,
    });
    expect(await countOrders()).toBe(3);
  });

  it('stores no order if the database fails in the last save', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    // PostgreSQL refuses this character in the job's list of orders not saved, which is written
    // after the orders
    exchangeSync.mockImplementation(() =>
      of([...exchangeOrders(3), { id: 'BAD', unreadable: 'refused: \u0000' }]),
    );

    const jobId = await startSync(token);
    await syncJobs.waitForJobs();

    expect(await countOrders()).toBe(0);
    expect(await storedJob(jobId)).toMatchObject({
      state: 'FAILED',
      endedAt: expect.any(Date),
      message: 'Internal server error',
      savedCount: 0,
      notSaved: [],
    });

    // The key is free, and nothing of the failed sync is in the way
    exchangeSync.mockImplementation(() => of(exchangeOrders(3)));
    const nextJobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect(await storedJob(nextJobId)).toMatchObject({
      state: 'DONE',
      savedCount: 3,
    });
  });

  // More values than PostgreSQL takes in one statement, so Prisma splits the insert
  it('saves a first sync of 4,000 orders whole, or not at all', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const orders = exchangeOrders(4000);

    // The id of the last one is too long for its column: the statements before it succeed
    exchangeSync.mockImplementation(() =>
      of([...orders.slice(0, -1), { ...orders.at(-1), id: 'X'.repeat(300) }]),
    );
    const failedJobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect((await storedJob(failedJobId)).state).toBe('FAILED');
    expect(await countOrders()).toBe(0);

    exchangeSync.mockImplementation(() => of(orders));
    const jobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      savedCount: 4000,
      skippedCount: 0,
    });
    expect(await countOrders()).toBe(4000);
  }, 60_000);

  it('is no matter of the command line, which leaves a dead job alone', async () => {
    const jobId = await leaveJobRunning(longAgo);
    const setTimer = jest.spyOn(global, 'setTimeout');
    const checkTimers = () =>
      setTimer.mock.calls.filter(([, delay]) => delay === limitMs);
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
    expect(await storedJob(jobId)).toMatchObject({
      state: 'RUNNING',
      endedAt: null,
      message: null,
    });
    expect(checkTimers()).toEqual([]);

    // The HTTP app has the timer that the command line has not
    await startApp();
    expect(checkTimers()).toHaveLength(1);
  });
});
