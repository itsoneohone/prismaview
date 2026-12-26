import * as argon from 'argon2';
import * as pactum from 'pactum';
import { CommandFactory } from 'nest-commander';
import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Prisma } from '@/generated/prisma/client';
import { AccessKeyStub } from '@access-key/stubs';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { AppClientModule } from '@app/app.client.module';
import { setupPipes } from '@app/app.config';
import { AppModule } from '@app/app.module';
import { Period, SyncMode } from '@lib/exchange/exchange.base';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { KrakenExchange } from '@lib/exchange/kraken-exchange';
import {
  fakeNetwork,
  krakenAccount,
  krakenLedgerAccount,
  krakenLedgerRow,
  krakenMarketAnswers,
  krakenTrade,
  krakenTradesAccount,
  orderRows,
  syncSession,
  syncSessionOf,
} from '@lib/exchange/stubs';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import {
  ORDER_SYNC_TIMEOUT_SETTING,
  parseOrderSyncTimeout,
} from '@order/order-sync-timeout';
import { ccxtOrderStatic } from '@order/stubs';
import { SYNC_OVERLAP_MS } from '@order/sync-periods';
import { PriceService } from '@price/price.service';
import { PrismaService } from '@prismaModule/prisma.service';
import { assertTestDatabase } from './assert-test-database';

type OrderOfCcxt = { id: string; timestamp?: number };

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
    message:
      'This sync did not finish. What it saved is kept. Sync again with RECENT to read the rest. If it was to bring back orders you deleted, run it again in the same mode instead.',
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
  // The newest first, a second apart
  const exchangeOrders = (count: number, first = 0) =>
    Array.from({ length: count }, (_, i) => ({
      ...ccxtOrderStatic,
      id: `E2E-RECOVERY-${first + i}`,
      timestamp: ccxtOrderStatic.timestamp - (first + i) * 1000,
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
  const postSync = (token: string, syncMode = SyncMode.ALL) =>
    pactum
      .spec()
      .post(`${url}/order/sync`)
      .withBearerToken(token)
      .withBody({ accessKeyId, syncMode });
  const startSync = (token: string, syncMode?: SyncMode): Promise<number> =>
    postSync(token, syncMode)
      .expectStatus(HttpStatus.ACCEPTED)
      .returns('jobId')
      .toss() as unknown as Promise<number>;
  const getJob = (token: string, jobId: number) =>
    pactum
      .spec()
      .get(`${url}/order/sync/${jobId}`)
      .withBearerToken(token)
      .expectStatus(HttpStatus.OK);

  // Stub the exchange with one that gives each of these pages when the test lets it
  const gateExchange = (...pages: OrderOfCcxt[][]) => {
    let begin: () => void;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    const gates = pages.map(() => {
      let open: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    });
    exchangeSync.mockImplementation(
      syncSession(async function* () {
        begin();
        for (const [i, page] of pages.entries()) {
          await gates[i].opened;
          yield orderRows(page);
        }
      }),
    );
    const openAll = () => gates.forEach(({ open }) => open());
    // Before the app is closed, which waits for the sync
    stopApps.push(async () => openAll());
    return { begun, openFirst: gates[0].open, openAll };
  };
  const pagesSaved = async (jobId: number, pages: number) => {
    while ((await storedJob(jobId)).pagesRead < pages) {
      // The write is under way
    }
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
      .spyOn(KrakenExchange.prototype, 'withSyncSession')
      .mockImplementation(syncSessionOf(exchangeOrders(1)));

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
    const exchange = gateExchange(exchangeOrders(1), exchangeOrders(1, 1));
    const jobId = await startSync(token);
    await exchange.begun;
    // The page saved moves `updatedAt`, so the job is live again
    await makeOld(jobId);
    exchange.openFirst();
    await pagesSaved(jobId, 1);

    const second = await startApp();
    expect((await storedJob(jobId)).state).toBe('RUNNING');
    // What the timer of the second app calls
    await second.syncJobs.failDeadJobs();
    expect((await storedJob(jobId)).state).toBe('RUNNING');
    await postSync(token)
      .expectStatus(HttpStatus.CONFLICT)
      .expectJsonLike({ jobId });

    exchange.openAll();
    await syncJobs.waitForJobs();
    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      savedCount: 2,
    });
  });

  it('saves nothing more for a job that was marked as failed while its sync went on', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const exchange = gateExchange(exchangeOrders(3), exchangeOrders(3, 3));
    const jobId = await startSync(token);
    exchange.openFirst();
    await pagesSaved(jobId, 1);
    await makeOld(jobId);

    await getJob(token, jobId).expectJsonLike({
      state: 'FAILED',
      part: 'ORDERS',
      message: deadJob.message,
      savedCount: 3,
    });
    const marked = await storedJob(jobId);
    const progress = await prisma.syncProgress.findMany({ where: { jobId } });
    exchange.openAll();
    await syncJobs.waitForJobs();

    expect(marked).toMatchObject(deadJob);
    expect(await storedJob(jobId)).toEqual(marked);
    expect(await countOrders()).toBe(3);
    expect(progress).toHaveLength(1);
    expect(progress[0].finishedAt).toBeNull();
    expect(await prisma.syncProgress.findMany({ where: { jobId } })).toEqual(
      progress,
    );
  });

  it('finishes with RECENT a sync that stopped, without what is covered or was deleted', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const orders = exchangeOrders(6);
    const asked: Period[] = [];
    let pagesLeft = 2;
    // Pages of two orders, until the exchange fails
    exchangeSync.mockImplementation(
      syncSession(async function* (_part, period) {
        asked.push(period);
        const rows = orderRows(orders).filter(
          ({ time }) => period.start <= time && time <= period.end,
        );
        for (let i = 0; i < rows.length; i += 2) {
          if (pagesLeft === 0) {
            throw new Error('stop');
          }
          pagesLeft -= 1;
          yield rows.slice(i, i + 2);
        }
      }),
    );

    const stoppedId = await startSync(token, SyncMode.RECENT);
    await syncJobs.waitForJobs();
    const stopped = await storedJob(stoppedId);
    expect(stopped).toMatchObject({
      state: 'FAILED',
      part: 'ORDERS',
      message: 'The sync of the orders failed. Internal server error',
      savedCount: 4,
    });
    expect(await countOrders()).toBe(4);
    await prisma.order.deleteMany({ where: { orderId: orders[1].id } });

    pagesLeft = Infinity;
    asked.length = 0;
    const jobId = await startSync(token, SyncMode.RECENT);
    await syncJobs.waitForJobs();

    const job = await storedJob(jobId);
    // It meets again the order at whose time the first one stopped
    expect(job).toMatchObject({
      state: 'DONE',
      part: null,
      savedCount: 2,
      skippedCount: 1,
    });
    expect(asked).toEqual([
      {
        start: stopped.startedAt.getTime() - SYNC_OVERLAP_MS + 1,
        end: job.startedAt.getTime(),
      },
      { start: 0, end: orders[3].timestamp },
    ]);
    const stored = await prisma.order.findMany({ where: { userId } });
    expect(stored.map(({ orderId }) => orderId).sort()).toEqual(
      orders.filter((_, i) => i !== 1).map(({ id }) => id),
    );

    // The progress goes with the row of the key
    await prisma.accessKey.delete({ where: { id: accessKeyId } });
    expect(await prisma.syncProgress.count()).toBe(0);
  });

  it('does not mark a job while its orders are being saved', async () => {
    const { app, syncJobs, prisma: appPrisma } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const exchange = gateExchange(exchangeOrders(3));
    const jobId = await startSync(token);
    await exchange.begun;
    await makeOld(jobId);

    // Start the check when the orders are inserted and nothing is committed yet
    let check: Promise<void> | undefined;
    const transaction = appPrisma.$transaction.bind(appPrisma);
    jest.spyOn(appPrisma, '$transaction').mockImplementation(((
      work: (tx: unknown) => Promise<unknown>,
      options: object,
    ) =>
      transaction(async (tx) => {
        const result = await work(tx);
        if (check) {
          // Not the transaction of the page, but one after it
          return result;
        }
        check = syncJobs.failDeadJobs();
        // Until the database makes the check wait for the row
        for (let waiting = 0; waiting === 0;) {
          [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`;
        }
        return result;
      }, options)) as never);
    exchange.openAll();
    await syncJobs.waitForJobs();
    await check;

    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      savedCount: 3,
      message: null,
    });
    expect(await countOrders()).toBe(3);
  });

  it('stores no order of a page if the database fails in its last write, and keeps the pages before', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const [first, second] = [exchangeOrders(2), exchangeOrders(3, 2)];
    // PostgreSQL refuses this character in the job's list of orders not saved, which is written
    // after the orders
    const bad = { id: 'BAD', unreadable: 'refused: \u0000' };
    exchangeSync.mockImplementation(syncSessionOf(first, [...second, bad]));

    const jobId = await startSync(token);
    await syncJobs.waitForJobs();

    expect(await countOrders()).toBe(2);
    expect(await storedJob(jobId)).toMatchObject({
      state: 'FAILED',
      endedAt: expect.any(Date),
      message: 'The sync of the orders failed. Internal server error',
      pagesRead: 1,
      savedCount: 2,
      notSaved: [],
    });
    expect(
      await prisma.syncProgress.findMany({ where: { jobId } }),
    ).toMatchObject([
      { reachedBackTo: new Date(first[1].timestamp), finishedAt: null },
    ]);

    // The key is free, and nothing of the failed sync is in the way
    exchangeSync.mockImplementation(syncSessionOf(first, second));
    const nextJobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect(await storedJob(nextJobId)).toMatchObject({
      state: 'DONE',
      savedCount: 3,
      skippedCount: 2,
    });
  });

  it('adds the orders not saved of each page to the list of the job', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const odd = (id: string) => ({ id, unreadable: `it's "odd"` });
    exchangeSync.mockImplementation(
      syncSessionOf([odd('A')], exchangeOrders(1), [odd('B'), odd('C')]),
    );

    const jobId = await startSync(token);
    await syncJobs.waitForJobs();

    await getJob(token, jobId).expectJsonLike({
      state: 'DONE',
      savedCount: 1,
      notSaved: ['A', 'B', 'C'].map((orderId) => ({
        orderId,
        reason: `it's "odd"`,
      })),
    });
  });

  it('saves a first sync of 4,000 orders, page by page', async () => {
    const { app, syncJobs } = await startApp();
    await app.listen(process.env.APP_PORT);
    const token = await signIn();
    const pages = Array.from({ length: 80 }, (_, i) =>
      exchangeOrders(50, i * 50),
    );

    // PostgreSQL refuses a character in the list of orders not saved, so the whole last page is not saved
    const bad = { id: 'BAD', unreadable: 'refused: \u0000' };
    exchangeSync.mockImplementation(
      syncSessionOf(...pages.slice(0, -1), [...pages.at(-1).slice(0, -1), bad]),
    );
    const failedJobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect((await storedJob(failedJobId)).state).toBe('FAILED');
    expect(await countOrders()).toBe(3950);

    exchangeSync.mockImplementation(syncSessionOf(...pages));
    const jobId = await startSync(token);
    await syncJobs.waitForJobs();
    expect(await storedJob(jobId)).toMatchObject({
      state: 'DONE',
      pagesRead: 80,
      savedCount: 50,
      skippedCount: 3950,
    });
    expect(await countOrders()).toBe(4000);
  }, 60_000);

  it('stores the trades after the orders, and by id those made before the period, once each', async () => {
    // The real client on a faked network: how it reads and what is asked of the database are both
    // part of this
    exchangeSync.mockRestore();
    const { syncJobs, prisma: appPrisma } = await startApp();
    const at = (time: string) => new Date(time).getTime() / 1000;
    const exact = '0.123456789012345678';
    const trades = {
      'T-EARLY': krakenTrade('STRADDLES', at('2024-01-06T00:00:00Z')),
      'T-LATE': krakenTrade('STRADDLES', at('2024-01-16T00:00:00Z'), {
        vol: exact,
      }),
      'T-MARGIN': krakenTrade('OTHER', at('2024-01-16T00:00:00Z'), {
        margin: '10.0',
      }),
    };
    const askedById: string[] = [];
    const sync = async (syncMode: SyncMode) => {
      const client = new KrakenExchange({
        userId,
        accessKeyId,
        exchange: 'KRAKEN',
        key: 'the-exchange-key',
        secret: Buffer.from('the-exchange-secret').toString('base64'),
      });
      const account = krakenTradesAccount(trades);
      fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ...account,
        Ledgers: krakenLedgerAccount({}),
        QueryTrades: (params) => {
          askedById.push(params.txid);
          return account.QueryTrades(params);
        },
        ClosedOrders: krakenAccount({
          STRADDLES: {
            opentm: at('2024-01-05T00:00:00Z'),
            // ccxt reads this 1 ms too low, as the period starts at this very time
            closetm: 1708443071.703,
            trades: ['T-EARLY', 'T-LATE', 'GONE'],
          },
          BEFORE: {
            opentm: at('2024-01-02T00:00:00Z'),
            closetm: at('2024-01-03T00:00:00Z'),
            trades: ['T-NOT-ASKED'],
          },
        }),
      });
      jest.spyOn(ExchangeFactory, 'create').mockReturnValue(client);
      const { jobId } = await syncJobs.start(
        userId,
        await appPrisma.accessKey.findUniqueOrThrow({
          where: { id: accessKeyId },
        }),
        syncMode,
        new Date(1708443071703),
        new Date('2024-03-01T00:00:00Z'),
      );
      await syncJobs.waitForJobs();
      return storedJob(jobId);
    };

    expect(await sync(SyncMode.RANGE)).toMatchObject({
      state: 'DONE',
      savedCount: 1,
      savedTradeCount: 2,
      marginTradeCount: 0,
      notSaved: [{ tradeId: 'GONE', reason: 'the exchange did not return it' }],
    });
    expect(askedById).toEqual(['T-EARLY,T-LATE,GONE']);

    expect(await sync(SyncMode.ALL)).toMatchObject({
      state: 'DONE',
      savedCount: 1,
      skippedCount: 1,
      savedTradeCount: 0,
      skippedTradeCount: 2,
      marginTradeCount: 1,
    });
    expect(askedById).toHaveLength(1);
    const stored = await prisma.trade.findMany({
      where: { userId },
      orderBy: { datetime: 'asc' },
    });
    expect(stored).toMatchObject([
      {
        tradeId: 'T-EARLY',
        orderId: 'STRADDLES',
        accessKeyId,
        source: 'TRADES',
      },
      { tradeId: 'T-LATE', exchange: 'KRAKEN', symbol: 'BTC/USD' },
    ]);
    expect(stored[1].amount.toFixed()).toBe(exact);
  });

  it('leaves out only the rows with an id or a number that no column holds, and saves the rest of their pages', async () => {
    exchangeSync.mockRestore();
    const { syncJobs, prisma: appPrisma } = await startApp();
    const time = new Date('2024-01-01T00:00:00Z').getTime() / 1000;
    const tooLong = 'X'.repeat(300);
    const client = new KrakenExchange({
      userId,
      accessKeyId,
      exchange: 'KRAKEN',
      key: 'the-exchange-key',
      secret: Buffer.from('the-exchange-secret').toString('base64'),
    });
    const order = { opentm: time, closetm: time };
    fakeNetwork(client.exchange, {
      ...krakenMarketAnswers,
      ClosedOrders: krakenAccount({ 'O-1': order, [tooLong]: order }),
      ...krakenTradesAccount({
        'T-1': krakenTrade('O-1', time),
        'T-ORDER': krakenTrade(tooLong, time),
        'T-SMALL': krakenTrade('O-1', time, { cost: '1e-999999999' }),
        [tooLong]: krakenTrade('O-1', time),
      }),
      Ledgers: krakenLedgerAccount({
        'L-1': krakenLedgerRow(time),
        'L-REFID': krakenLedgerRow(time, { refid: tooLong }),
        [tooLong]: krakenLedgerRow(time),
      }),
    });
    jest.spyOn(ExchangeFactory, 'create').mockReturnValue(client);

    const { jobId } = await syncJobs.start(
      userId,
      await appPrisma.accessKey.findUniqueOrThrow({
        where: { id: accessKeyId },
      }),
      SyncMode.ALL,
    );
    await syncJobs.waitForJobs();

    const id = `${'X'.repeat(64)}...`;
    const job = await storedJob(jobId);
    expect(job).toMatchObject({
      state: 'DONE',
      savedCount: 1,
      savedTradeCount: 1,
      savedLedgerCount: 1,
    });
    expect(job.notSaved).toHaveLength(6);
    expect(job.notSaved).toEqual(
      expect.arrayContaining([
        { orderId: id, reason: 'its id is too long' },
        { tradeId: id, reason: 'its id is too long' },
        { tradeId: 'T-ORDER', reason: 'its order id is too long' },
        { tradeId: 'T-SMALL', reason: 'its cost cannot be stored' },
        { ledgerId: id, reason: 'its id is too long' },
        { ledgerId: 'L-REFID', reason: 'its reference id is too long' },
      ]),
    );
  });

  it('stores the ledger after a stop in its middle, each row once, also with a second key of the account', async () => {
    exchangeSync.mockRestore();
    const { syncJobs, prisma: appPrisma } = await startApp();
    const at = (time: string) => new Date(time).getTime() / 1000;
    const exact = '-123456789012345678.123456789012345678';
    const account = krakenLedgerAccount(
      {
        'L-1': krakenLedgerRow(at('2024-01-01T00:00:00Z'), {
          type: 'a type that nobody knows',
          subtype: 'x'.repeat(1000),
          asset: 'X'.repeat(100),
          amount: exact,
        }),
        'L-2': krakenLedgerRow(at('2024-01-02T00:00:00Z')),
        'L-3': krakenLedgerRow(at('2024-01-03T00:00:00Z')),
        'L-ODD': krakenLedgerRow(at('2024-01-03T00:00:00Z'), { amount: 'x' }),
      },
      2,
    );
    const sync = async (
      keyId: number,
      syncMode: SyncMode,
      pages = Infinity,
    ) => {
      let pagesLeft = pages;
      const client = new KrakenExchange({
        userId,
        accessKeyId: keyId,
        exchange: 'KRAKEN',
        key: 'the-exchange-key',
        secret: Buffer.from('the-exchange-secret').toString('base64'),
      });
      fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ...krakenTradesAccount({}),
        ClosedOrders: krakenAccount({}),
        Ledgers: (params) => {
          pagesLeft -= 1;
          return pagesLeft < 0
            ? Promise.reject(new Error('stop'))
            : account(params);
        },
      });
      jest.spyOn(ExchangeFactory, 'create').mockReturnValue(client);
      const { jobId } = await syncJobs.start(
        userId,
        await appPrisma.accessKey.findUniqueOrThrow({ where: { id: keyId } }),
        syncMode,
      );
      await syncJobs.waitForJobs();
      return storedJob(jobId);
    };

    expect(await sync(accessKeyId, SyncMode.ALL, 1)).toMatchObject({
      state: 'FAILED',
      part: 'LEDGER',
      savedLedgerCount: 1,
      notSaved: [{ ledgerId: 'L-ODD', reason: 'its amount cannot be read' }],
    });
    expect(await sync(accessKeyId, SyncMode.RECENT)).toMatchObject({
      state: 'DONE',
      savedLedgerCount: 2,
      skippedLedgerCount: 1,
    });

    const { id: secondKeyId } = await prisma.accessKey.create({
      data: {
        ...AccessKeyStub(userId),
        secret: new SecretCipherService(new ConfigService()).encrypt('s'),
      },
    });
    for (const [keyId, syncMode] of [
      [accessKeyId, SyncMode.ALL],
      [secondKeyId, SyncMode.RECENT],
    ] as const) {
      expect(await sync(keyId, syncMode)).toMatchObject({
        state: 'DONE',
        savedLedgerCount: 0,
        skippedLedgerCount: 3,
      });
    }

    const stored = await prisma.ledgerEntry.findMany({
      where: { userId },
      orderBy: { datetime: 'asc' },
    });
    expect(stored.map(({ ledgerId }) => ledgerId)).toEqual([
      'L-1',
      'L-2',
      'L-3',
    ]);
    for (const row of stored) {
      expect(row).toMatchObject({
        accessKeyId,
        exchange: 'KRAKEN',
        // The name of the coin of L-1 is too long for a transfer
        isBuilt: row.ledgerId !== 'L-1',
        builtTradeId: null,
      });
    }
    const transfers = await prisma.transfer.findMany({
      where: { userId },
      orderBy: { datetime: 'asc' },
    });
    expect(transfers).toMatchObject(
      stored.slice(1).map(({ ledgerId, builtTransferId, rawData }) => ({
        id: builtTransferId,
        transferId: ledgerId,
        kind: 'DEPOSIT',
        accessKeyId,
        rawData,
      })),
    );
    expect(stored[0].amount.toFixed()).toBe(exact);
    expect(stored[0].currency).toBe('X'.repeat(100));
    expect(stored[1].rawData).toEqual(
      krakenLedgerRow(at('2024-01-02T00:00:00Z')),
    );
  });

  describe('that builds from the ledger', () => {
    const time = new Date('2024-01-16T00:00:00Z').getTime() / 1000;
    const amount = '0.123456789012345678';
    // A sale: the ledger alone makes a purchase of USD of it, so the pair is another one
    const sale = {
      'L-1': krakenLedgerRow(time, {
        refid: 'T-1',
        type: 'trade',
        asset: 'XXBT',
        amount: `-${amount}`,
        fee: '0',
      }),
      'L-2': krakenLedgerRow(time, {
        refid: 'T-1',
        type: 'trade',
        amount: '50',
        fee: '0.07',
      }),
    };
    const listed = {
      'T-1': krakenTrade('O-1', time, { type: 'sell', vol: amount }),
    };
    const built = {
      tradeId: 'T-1',
      orderId: 'O-1',
      source: 'TRADES',
      side: 'SELL',
      symbol: 'BTC/USD',
      feeCurrency: 'USD',
    };
    type Account = {
      ledger?: Parameters<typeof krakenLedgerAccount>[0];
      trades?: Parameters<typeof krakenTradesAccount>[0];
    };
    let app: Awaited<ReturnType<typeof startApp>>;

    beforeEach(async () => {
      exchangeSync.mockRestore();
      app = await startApp();
    });

    const start = async (
      { ledger = {}, trades = {} }: Account,
      keyId = accessKeyId,
    ) => {
      const client = new KrakenExchange({
        userId,
        accessKeyId: keyId,
        exchange: 'KRAKEN',
        key: 'the-exchange-key',
        secret: Buffer.from('the-exchange-secret').toString('base64'),
      });
      fakeNetwork(client.exchange, {
        ...krakenMarketAnswers,
        ...krakenTradesAccount(trades),
        ClosedOrders: krakenAccount({}),
        Ledgers: krakenLedgerAccount(ledger),
      });
      const accessKey = await prisma.accessKey.findUniqueOrThrow({
        where: { id: keyId },
      });
      jest.spyOn(ExchangeFactory, 'create').mockReturnValue(client);
      const { jobId } = await app.syncJobs.start(
        userId,
        accessKey,
        SyncMode.ALL,
      );
      return jobId;
    };
    const sync = async (account: Account) => {
      const jobId = await start(account);
      await app.syncJobs.waitForJobs();
      return storedJob(jobId);
    };
    const expectOneTrade = async () => {
      const trades = await prisma.trade.findMany({ where: { userId } });
      expect(trades).toMatchObject([built]);
      expect(trades[0].fee.toFixed()).toBe('0.07');
      expect(trades[0].amount.toFixed()).toBe(amount);
      const rows = await prisma.ledgerEntry.findMany({ where: { userId } });
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          isBuilt: true,
          builtTradeId: trades[0].id,
        });
      }
      expect(await prisma.transfer.count({ where: { userId } })).toBe(0);
    };
    /** Do something in each transaction of the app, after its work and before its end */
    const beforeCommit = (
      act: (tx: Prisma.TransactionClient) => Promise<void>,
    ) => {
      const transaction = app.prisma.$transaction.bind(app.prisma);
      return jest.spyOn(app.prisma, '$transaction').mockImplementation(((
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options: object,
      ) =>
        transaction(async (tx) => {
          const result = await work(tx);
          await act(tx);
          return result;
        }, options)) as never);
    };

    it.each<[string, Account, Account]>([
      ['the list', { trades: listed }, { ledger: sale }],
      ['the ledger', { ledger: sale }, { trades: listed }],
    ])(
      'stores a trade once, with the fee of the ledger, if it comes first from %s',
      async (_name, first, second) => {
        expect(await sync(first)).toMatchObject({ state: 'DONE' });
        expect(await sync(second)).toMatchObject({ state: 'DONE' });
        await expectOneTrade();

        const both = { ledger: sale, trades: listed };
        expect(await sync(both)).toMatchObject({
          state: 'DONE',
          savedTradeCount: 0,
          skippedTradeCount: 1,
        });
        await expectOneTrade();
      },
    );

    it('stores a trade once if two keys of the account sync at the same time', async () => {
      const { id: secondKeyId } = await prisma.accessKey.create({
        data: {
          ...AccessKeyStub(userId),
          secret: new SecretCipherService(new ConfigService()).encrypt('s'),
        },
      });
      let second: Promise<number> | undefined;
      beforeCommit(async (tx) => {
        if (second || (await tx.trade.count({ where: { userId } })) === 0) {
          return;
        }
        // The first key has built the trade, and nobody else can see it yet
        second = start({ trades: listed }, secondKeyId);
        for (let waiting = 0; waiting === 0;) {
          [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`;
        }
      });

      expect(await sync({ ledger: sale })).toMatchObject({ state: 'DONE' });
      const secondJobId = await second;
      await app.syncJobs.waitForJobs();

      expect(await storedJob(secondJobId)).toMatchObject({
        state: 'DONE',
        savedTradeCount: 1,
      });
      await expectOneTrade();
    });

    /** A row of a delisting */
    const row = (asset: string, amount: string) =>
      krakenLedgerRow(time, {
        refid: 'GONE',
        type: 'transfer',
        subtype: 'delistingconversion',
        asset,
        amount,
        fee: '0',
      });

    it('makes one trade of an event whose first rows had become transfers', async () => {
      const first = {
        'G-1': row('MATIC04.S', '-200'),
        'G-2': row('MATIC', '200'),
      };
      expect(await sync({ ledger: first })).toMatchObject({ state: 'DONE' });
      expect(await prisma.transfer.count({ where: { userId } })).toBe(2);

      const ledger = {
        ...first,
        'G-3': row('MATIC', '-200'),
        'G-4': row('POL', '50'),
      };
      expect(await sync({ ledger })).toMatchObject({ state: 'DONE' });

      const trades = await prisma.trade.findMany({ where: { userId } });
      expect(trades).toMatchObject([{ tradeId: 'GONE', source: 'LEDGER' }]);
      expect(trades[0].amount.toFixed()).toBe('50');
      expect(trades[0].cost.toFixed()).toBe('200');
      expect(await prisma.transfer.count({ where: { userId } })).toBe(0);
      const rows = await prisma.ledgerEntry.findMany({ where: { userId } });
      expect(rows).toHaveLength(4);
      for (const stored of rows) {
        expect(stored).toMatchObject({
          isBuilt: true,
          builtTradeId: trades[0].id,
          builtTransferId: null,
        });
      }
    });

    it('makes transfers of a delisting at 1:1 whose first rows had become a trade', async () => {
      const stored = async () => {
        const where = { userId };
        const trades = await prisma.trade.findMany({ where });
        const transfers = await prisma.transfer.findMany({
          where,
          orderBy: { transferId: 'asc' },
        });
        const rows = await prisma.ledgerEntry.findMany({
          where,
          orderBy: { ledgerId: 'asc' },
        });
        return { trades, transfers, rows };
      };
      const moves = {
        'G-1': row('MATIC04.S', '-200'),
        'G-2': row('MATIC', '200'),
      };
      expect(await sync({ ledger: moves })).toMatchObject({ state: 'DONE' });
      const first = await stored();
      expect(first.trades).toEqual([]);
      expect(first.transfers.map(({ kind }) => kind)).toEqual([
        'INTERNAL',
        'INTERNAL',
      ]);

      // Not complete, so nothing stays stored
      const waiting = { ...moves, 'G-3': row('MATIC', '-200') };
      expect(await sync({ ledger: waiting })).toMatchObject({ state: 'DONE' });
      const second = await stored();
      expect(second.trades).toEqual([]);
      expect(second.transfers).toEqual([]);
      expect(second.rows).toHaveLength(3);
      for (const entry of second.rows) {
        expect(entry).toMatchObject({ isBuilt: false, builtTransferId: null });
      }

      const early = { ...waiting, 'G-4': row('POL', '120') };
      expect(await sync({ ledger: early })).toMatchObject({ state: 'DONE' });
      const third = await stored();
      expect(third.trades).toMatchObject([
        { tradeId: 'GONE', source: 'LEDGER' },
      ]);
      expect(third.transfers).toEqual([]);

      const all = { ...early, 'G-5': row('POL', '80') };
      expect(await sync({ ledger: all })).toMatchObject({ state: 'DONE' });
      const last = await stored();
      expect(last.trades).toEqual([]);
      expect(
        last.transfers.map(({ transferId, kind, amount }) => [
          transferId,
          kind,
          amount.toFixed(),
        ]),
      ).toEqual([
        ['G-1', 'INTERNAL', '-200'],
        ['G-2', 'INTERNAL', '200'],
        ['G-3', 'INTERNAL', '-200'],
        ['G-4', 'INTERNAL', '120'],
        ['G-5', 'INTERNAL', '80'],
      ]);
      expect(last.rows).toHaveLength(5);
      for (const [i, entry] of last.rows.entries()) {
        expect(entry).toMatchObject({
          isBuilt: true,
          builtTradeId: null,
          builtTransferId: last.transfers[i].id,
        });
      }

      // Again, with no new row
      expect(await sync({ ledger: all })).toMatchObject({ state: 'DONE' });
      expect(await stored()).toEqual(last);
    });

    it('goes on at the next sync if the build stops, with no batch saved in part', async () => {
      const ledger = Object.fromEntries(
        Array.from({ length: 60 }, (_, i) => [
          `L-${i}`,
          krakenLedgerRow(time + i),
        ]),
      );
      const countTransfers = () => prisma.transfer.count({ where: { userId } });
      const stop = beforeCommit(async (tx) => {
        if ((await tx.transfer.count({ where: { userId } })) === 60) {
          throw new Error('stop');
        }
      });

      expect(await sync({ ledger })).toMatchObject({
        state: 'FAILED',
        part: 'LEDGER',
        savedLedgerCount: 60,
      });
      expect(await countTransfers()).toBe(50);
      expect(
        await prisma.ledgerEntry.count({ where: { userId, isBuilt: true } }),
      ).toBe(50);

      stop.mockRestore();
      expect(await sync({ ledger })).toMatchObject({ state: 'DONE' });
      expect(await countTransfers()).toBe(60);
      expect(
        await prisma.ledgerEntry.count({ where: { userId, isBuilt: false } }),
      ).toBe(0);
    });
  });

  // Prisma does not know them, so a generated migration could drop them
  it('has the two unique indexes that are written by hand in the migrations', async () => {
    const indexes = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE indexname IN (
        'order_sync_job_accessKeyId_running_key',
        'order_userId_orderId_no_exchange_key'
      )
      ORDER BY indexname DESC`;

    expect(indexes.map(({ indexdef }) => indexdef)).toEqual([
      expect.stringMatching(
        /^CREATE UNIQUE INDEX .*\("userId", "orderId"\) WHERE \(exchange IS NULL\)$/,
      ),
      expect.stringMatching(
        /^CREATE UNIQUE INDEX .*\("accessKeyId"\) WHERE \(state = 'RUNNING'::"OrderSyncJobStateEnum"\)$/,
      ),
    ]);
  });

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
