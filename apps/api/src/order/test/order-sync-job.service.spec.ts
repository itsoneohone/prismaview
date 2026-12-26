import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import {
  AuthenticationError,
  ExchangeError,
  NetworkError,
  PermissionDenied,
  RateLimitExceeded,
} from 'ccxt';
import { AccessKey, ExchangeNameEnum } from '@/generated/prisma/client';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';
import { SyncMode } from '@lib/exchange/exchange.base';
import { ExchangeFactory } from '@lib/exchange/exchange.factory';
import { KeyCheckResult } from '@lib/exchange/shared/key-check';
import { orderRows, syncSession } from '@lib/exchange/stubs';
import { CryptoExchange } from '@lib/exchange/types';
import { OrderController } from '@order/order.controller';
import { OrderService } from '@order/order.service';
import { OrderSyncJobService } from '@order/order-sync-job.service';
import { ccxtOrderStatic, userId } from '@order/stubs';
import { duplicateRow, syncTables } from '@order/stubs/sync-tables';

const EXCHANGE_TEXT = 'text-of-the-exchange';
const SECRET = 'the-exchange-secret';
const LIMIT_SECONDS = 90;
const DEAD_JOB_MESSAGE =
  'This sync did not finish. What it saved is kept. Sync again with RECENT to read the rest. If it was to bring back orders you deleted, run it again in the same mode instead.';

const cipher = new SecretCipherService({
  get: (name: string) =>
    name === ACCESS_KEY_ENCRYPTION_KEY
      ? TEST_ACCESS_KEY_ENCRYPTION_KEY
      : undefined,
} as unknown as ConfigService);

/** A promise that the test settles */
function gate() {
  let open: () => void;
  let fail: (error: Error) => void;
  const passed = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { passed, open, fail };
}

describe('OrderSyncJobService', () => {
  let tables: ReturnType<typeof syncTables>;
  let table: ReturnType<typeof syncTables>['orderSyncJob'];
  let orderService: OrderService;
  let service: OrderSyncJobService;
  let controller: OrderController;
  let orders: ReturnType<typeof gate>;
  let logSpies: jest.SpyInstance[];

  const validateCredentials = jest.fn<Promise<KeyCheckResult>, []>();
  const page = (order: object) =>
    orderRows([{ ...ccxtOrderStatic, id: 'NEW', ...order }]);
  const begun = jest.fn();
  // The sync reads two pages, then waits for the gate, then reads the last one
  const withSyncSession = jest.fn(
    syncSession(async function* () {
      begun();
      yield page({ id: 'NEW' });
      yield page({ id: 'STORED' });
      await orders.passed;
      yield page({ id: 'REJECTED', status: 'rejected' });
    }),
  );

  const accessKey = (changes: Partial<AccessKey> = {}): AccessKey => ({
    id: 7,
    name: 'my key',
    key: 'the-exchange-key',
    secret: cipher.encrypt(SECRET),
    exchange: ExchangeNameEnum.KRAKEN,
    isDeleted: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    userId,
    ...changes,
  });
  const start = (key = accessKey()) => service.start(userId, key, SyncMode.ALL);
  const failureOf = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('It did not fail');
      },
      (error: unknown) => error as HttpException,
    );
  const getJob = (jobId: number) => service.getJob(userId, String(jobId));
  const running = () => tables.jobs.filter((row) => row.state === 'RUNNING');
  const savedIds = () =>
    tables.orders.map(({ orderId }) => orderId).filter((id) => id !== 'STORED');
  // The database needs no more than some turns of the event loop
  const pagesSaved = async (pagesRead: number) => {
    while (tables.jobs.at(-1).pagesRead < pagesRead) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const logged = () => logSpies.flatMap((spy) => spy.mock.calls.flat());

  beforeEach(() => {
    jest.clearAllMocks();
    logSpies = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    orders = gate();
    // A test may never subscribe to it
    orders.passed.catch(() => undefined);
    validateCredentials.mockReset().mockResolvedValue({ status: 'accepted' });
    jest.spyOn(ExchangeFactory, 'create').mockReturnValue({
      tradesPermission: 'Query closed orders & trades',
      validateCredentials,
      withSyncSession,
    } as unknown as CryptoExchange);

    tables = syncTables();
    table = tables.orderSyncJob;
    tables.orders.push({
      id: 0,
      userId,
      orderId: 'STORED',
      exchange: ExchangeNameEnum.KRAKEN,
    });
    orderService = new OrderService(tables.prisma, cipher);
    service = new OrderSyncJobService(tables.prisma, orderService, {
      get: () => String(LIMIT_SECONDS),
    } as unknown as ConfigService);
    controller = new OrderController(orderService, service);
  });
  afterEach(async () => {
    orders.open();
    await service.waitForJobs();
    // Whatever happens, none of these is ever logged
    expect(logged().join('\n')).not.toMatch(
      new RegExp(`${EXCHANGE_TEXT}|${SECRET}|the-exchange-key`),
    );
    jest.restoreAllMocks();
  });

  describe('the answer to a sync', () => {
    it('should be 202 with the job id, before the orders arrive', async () => {
      const answer = await controller.syncOrders(userId, accessKey(), {
        accessKeyId: 7,
        syncMode: SyncMode.ALL,
      });

      expect(answer).toEqual({ jobId: tables.jobs[0].id });
      expect(
        Reflect.getMetadata(
          HTTP_CODE_METADATA,
          OrderController.prototype.syncOrders,
        ),
      ).toBe(HttpStatus.ACCEPTED);
      expect(running()).toHaveLength(1);
      expect(savedIds()).toEqual([]);
    });

    it('should be 409 with the id of the running job, without a call to the exchange', async () => {
      const { jobId } = await start();
      validateCredentials.mockClear();
      withSyncSession.mockClear();

      const error = await failureOf(start());

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toEqual({
        statusCode: 409,
        error: 'Conflict',
        message: 'A sync of this access key is already running.',
        jobId,
      });
      expect(validateCredentials).not.toHaveBeenCalled();
      expect(withSyncSession).not.toHaveBeenCalled();
      expect(tables.jobs).toHaveLength(1);
    });

    it('should start one of two syncs of a key at the same moment', async () => {
      const [first, second] = await Promise.allSettled([start(), start()]);

      expect(first).toEqual({ status: 'fulfilled', value: { jobId: 1 } });
      expect(second).toMatchObject({
        status: 'rejected',
        reason: { response: { statusCode: 409, jobId: 1 } },
      });
      expect(validateCredentials).toHaveBeenCalledTimes(1);
    });

    it('should let another key sync at the same time', async () => {
      await start();
      await start(accessKey({ id: 8 }));

      expect(running()).toHaveLength(2);
    });

    it('should let a key sync again after its job has ended', async () => {
      await start();
      orders.open();
      await service.waitForJobs();

      await expect(start()).resolves.toEqual({ jobId: 2 });
    });

    it('should try again if the running job ends before it can be named', async () => {
      table.create.mockRejectedValueOnce(duplicateRow());

      await expect(start()).resolves.toEqual({ jobId: 1 });
      expect(table.create).toHaveBeenCalledTimes(2);
    });

    it('should give up after a few tries, with an error that is not the one of the database', async () => {
      for (let i = 0; i < 10; i += 1) {
        table.create.mockRejectedValueOnce(duplicateRow());
      }

      const error = await failureOf(start());
      table.create.mockReset();

      // The global filter answers a plain Error with the generic 500
      expect(error.constructor).toBe(Error);
      expect(validateCredentials).not.toHaveBeenCalled();
    });
  });

  describe('a failure before the 202', () => {
    const cases: [string, () => void, new (...args: never[]) => Error][] = [
      ...(
        [
          [{ status: 'wrongKey' }, ForbiddenException],
          [
            { status: 'cannotReadTrades', permission: 'Trades' },
            ForbiddenException,
          ],
          [{ status: 'tooBroad', permissions: ['Funds'] }, ForbiddenException],
          [{ status: 'unreachable' }, BadGatewayException],
          [{ status: 'appError' }, InternalServerErrorException],
        ] as [KeyCheckResult, new () => Error][]
      ).map(
        ([result, errorClass]) =>
          [
            `the key check: ${result.status}`,
            () => validateCredentials.mockResolvedValueOnce(result),
            errorClass,
          ] as [string, () => void, new () => Error],
      ),
      [
        'an unexpected fault in the key check',
        () => validateCredentials.mockRejectedValueOnce(new TypeError('oops')),
        TypeError,
      ],
    ];

    it.each(cases)(
      'should answer %s as the sync itself does, and leave the key free',
      async (_name, fail, errorClass) => {
        fail();
        const expected = await failureOf(
          orderService.syncOrders(
            userId,
            accessKey(),
            SyncMode.ALL,
            undefined,
            undefined,
            async () => 1,
          ),
        );
        fail();

        const error = await failureOf(start());

        expect(error).toBeInstanceOf(errorClass);
        expect(error).toEqual(expected);
        expect(error.getResponse?.()).toEqual(expected.getResponse?.());
        expect(table.create).toHaveBeenCalledTimes(1);
        expect(tables.jobs).toEqual([]);
        expect(withSyncSession).not.toHaveBeenCalled();
        await expect(start()).resolves.toEqual({ jobId: 2 });
      },
    );

    it('should make no job if a check that needs no exchange fails', async () => {
      const range = await failureOf(
        service.start(
          userId,
          accessKey(),
          SyncMode.RANGE,
          new Date('2024-02-01'),
          new Date('2024-01-01'),
        ),
      );
      const secret = await failureOf(
        start(accessKey({ secret: 'stored-as-plain-text' })),
      );
      jest.mocked(ExchangeFactory.create).mockRestore();
      const notBuilt = await failureOf(
        start(accessKey({ exchange: ExchangeNameEnum.BINANCE })),
      );

      expect(range).toBeInstanceOf(BadRequestException);
      expect(secret).toBeInstanceOf(InternalServerErrorException);
      expect(secret.message).toMatch(/cannot be read/);
      expect(notBuilt.message).toMatch(/is not built/);
      expect(table.create).not.toHaveBeenCalled();
    });

    it('should answer a database error other than the duplicate, and start nothing', async () => {
      const databaseError = new PrismaClientKnownRequestError('no such key', {
        code: 'P2003',
        clientVersion: '0',
      });
      table.create.mockRejectedValueOnce(databaseError);

      const error = await failureOf(start());

      expect(error).toBe(databaseError);
      expect(table.create).toHaveBeenCalledTimes(1);
      expect(validateCredentials).not.toHaveBeenCalled();
      expect(withSyncSession).not.toHaveBeenCalled();
      expect(tables.jobs).toEqual([]);
      expect(service['running'].size).toBe(0);
    });

    it('should answer the first error, and log the second, if the job cannot be removed', async () => {
      validateCredentials.mockResolvedValueOnce({ status: 'wrongKey' });
      table.deleteMany.mockRejectedValueOnce(new Error('no connection'));

      const error = await failureOf(start());

      expect(error).toBeInstanceOf(ForbiddenException);
      expect(logged()).toContainEqual(
        expect.stringMatching(/^Could not remove order sync job "#1"/),
      );
    });
  });

  describe('the state of a job', () => {
    it('should give the part, and what is saved so far, while the sync runs', async () => {
      const { jobId } = await start();
      await pagesSaved(2);

      expect(savedIds()).toEqual(['NEW']);
      await expect(getJob(jobId)).resolves.toEqual({
        jobId,
        state: 'RUNNING',
        startedAt: expect.any(Date),
        endedAt: null,
        part: 'ORDERS',
        pagesRead: 2,
        savedCount: 1,
        skippedCount: 1,
        savedTradeCount: 0,
        skippedTradeCount: 0,
        marginTradeCount: 0,
        savedLedgerCount: 0,
        skippedLedgerCount: 0,
        notSaved: [],
        message: null,
      });
    });

    it('should give the counts, and the orders not saved with their reasons, at the end', async () => {
      const { jobId } = await start();
      orders.open();
      await service.waitForJobs();

      const job = await controller.getSyncJob(userId, String(jobId));

      expect(job).toEqual({
        jobId,
        state: 'DONE',
        startedAt: expect.any(Date),
        endedAt: expect.any(Date),
        part: null,
        pagesRead: 3,
        savedCount: 1,
        skippedCount: 1,
        savedTradeCount: 0,
        skippedTradeCount: 0,
        marginTradeCount: 0,
        savedLedgerCount: 0,
        skippedLedgerCount: 0,
        notSaved: [{ orderId: 'REJECTED', reason: expect.any(String) }],
        message: null,
      });
      expect(begun).toHaveBeenCalledTimes(1);
      expect(savedIds()).toEqual(['NEW']);
    });

    it('should start at the time where everything that the sync reads ends', async () => {
      const { jobId } = await start();
      orders.open();
      await service.waitForJobs();

      const { startedAt } = await getJob(jobId);
      expect(tables.progress).toEqual(
        ['ORDERS', 'TRADES', 'LEDGER'].map((part) =>
          expect.objectContaining({
            part,
            periodStart: new Date(0),
            periodEnd: startedAt,
          }),
        ),
      );
    });

    it('should have an `updatedAt` that each page saved moves', async () => {
      const nextPage = gate();
      withSyncSession.mockImplementationOnce(
        syncSession(async function* () {
          yield page({ id: 'A' });
          await nextPage.passed;
          yield page({ id: 'B' });
          await orders.passed;
        }),
      );
      const old = new Date(0);
      await start();

      await pagesSaved(1);
      tables.jobs[0].updatedAt = old;
      nextPage.open();
      await pagesSaved(2);

      expect(tables.jobs[0].updatedAt.getTime()).toBeGreaterThan(old.getTime());
    });

    it("should answer 404 for another user's job", async () => {
      const { jobId } = await start();

      await expect(
        service.getJob(userId + 1, String(jobId)),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it.each([
      '999',
      '0',
      '-1',
      '1.5',
      '1e0',
      'abc',
      ' ',
      // One more than the column can hold, and far more
      '2147483648',
      '99999999999999999999',
    ])('should answer 404 for the job id "%s"', async (jobId) => {
      await start();
      // As the database does with a number that is too large for the column
      const refuseBadId = ({ where }: Record<string, any>) => {
        if (!(Number.isInteger(where.id) && where.id <= 2147483647)) {
          throw new Error('Not an Int');
        }
      };
      table.findFirst.mockImplementation(async (query) => {
        refuseBadId(query);
        return null;
      });
      table.updateMany.mockImplementation(async (query) => {
        refuseBadId(query);
        return { count: 0 };
      });

      await expect(service.getJob(userId, jobId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  describe('a failure after the 202', () => {
    const internal = 'Internal server error';
    const databaseDown = () => Promise.reject(new Error('no connection'));

    it.each<[string, () => void, string]>([
      [
        'a rate limit',
        () => orders.fail(new RateLimitExceeded(EXCHANGE_TEXT)),
        'The exchange is refusing requests because too many were made. Wait a few minutes, then try again.',
      ],
      [
        'a wrong key',
        () => orders.fail(new AuthenticationError(EXCHANGE_TEXT)),
        'The exchange did not accept the provided API key and secret. See "Exchange key permissions" in the README.',
      ],
      [
        'a denied permission',
        () => orders.fail(new PermissionDenied(EXCHANGE_TEXT)),
        'The provided API key cannot read your trades. Turn on this permission: "Query closed orders & trades". See "Exchange key permissions" in the README.',
      ],
      [
        'an exchange that cannot be reached',
        () => orders.fail(new NetworkError(EXCHANGE_TEXT)),
        'Could not reach the exchange to check the key. Try again.',
      ],
      [
        'an error of the exchange that nobody knows',
        () => orders.fail(new ExchangeError(EXCHANGE_TEXT)),
        internal,
      ],
      [
        'the search for stored orders',
        () => {
          tables.order.findMany.mockImplementation(databaseDown);
          orders.open();
        },
        internal,
      ],
      [
        'the insert',
        () => {
          tables.order.createMany.mockRejectedValue(duplicateRow());
          orders.open();
        },
        internal,
      ],
    ])(
      'should end the job as FAILED, name the part and keep what is saved: %s',
      async (_name, fail, message) => {
        const { jobId } = await start();
        await pagesSaved(2);
        fail();

        // Rejects if a job does
        await expect(service.waitForJobs()).resolves.toBeUndefined();

        await expect(getJob(jobId)).resolves.toEqual({
          jobId,
          state: 'FAILED',
          startedAt: expect.any(Date),
          endedAt: expect.any(Date),
          part: 'ORDERS',
          pagesRead: 2,
          savedCount: 1,
          skippedCount: 1,
          savedTradeCount: 0,
          skippedTradeCount: 0,
          marginTradeCount: 0,
          savedLedgerCount: 0,
          skippedLedgerCount: 0,
          notSaved: [],
          message: `The sync of the orders failed. ${message}`,
        });
        expect(savedIds()).toEqual(['NEW']);
        await expect(start()).resolves.toEqual({ jobId: jobId + 1 });
      },
    );

    it.each<[string, () => void]>([
      ['a finished sync', () => orders.open()],
      ['a failed sync', () => orders.fail(new NetworkError(EXCHANGE_TEXT))],
    ])('should log that the end of %s cannot be saved', async (_name, end) => {
      await start();
      await pagesSaved(2);
      table.updateMany.mockRejectedValue(new Error('no connection'));
      end();

      await expect(service.waitForJobs()).resolves.toBeUndefined();

      expect(logged()).toContainEqual(
        expect.stringMatching(/^Could not save the end of order sync job "#1"/),
      );
      // It holds its key until it is old enough
      expect(running()).toHaveLength(1);
      table.updateMany.mockReset().mockResolvedValue({ count: 0 });
    });

    it('should name no part if it fails before the first one', async () => {
      withSyncSession.mockImplementationOnce(() =>
        Promise.reject(new NetworkError(EXCHANGE_TEXT)),
      );

      const { jobId } = await start();
      await service.waitForJobs();

      await expect(getJob(jobId)).resolves.toMatchObject({
        state: 'FAILED',
        part: null,
        message: 'Could not reach the exchange to check the key. Try again.',
      });
    });

    it('should end the job as FAILED if its DONE cannot be saved', async () => {
      const { jobId } = await start();
      const write = table.updateMany.getMockImplementation();
      table.updateMany.mockImplementation((query) =>
        query.data.state === 'DONE' ? databaseDown() : write(query),
      );
      orders.open();
      await service.waitForJobs();

      await expect(getJob(jobId)).resolves.toMatchObject({
        state: 'FAILED',
        // The last part that it read
        message: `The sync of the ledger failed. ${internal}`,
        savedCount: 1,
      });
    });

    it('should save each page with a time limit of its own', async () => {
      await start();
      orders.open();
      await service.waitForJobs();

      // The part, twice, the start of the period, three pages and its end; for the trades and
      // the ledger the same without a page, the search for the trades that the orders lack,
      // and one batch of the build from the ledger
      expect(tables.$transaction).toHaveBeenCalledTimes(7 + 4 + 1 + 4 + 1);
      for (const [, { timeout }] of tables.$transaction.mock.calls) {
        expect(timeout).toBeGreaterThan(5_000);
        expect(timeout).toBeLessThan(60_000);
      }
    });

    it('should save nothing more for a job that was marked as failed meanwhile, and log no error', async () => {
      const { jobId } = await start();
      await pagesSaved(2);
      Object.assign(tables.jobs[0], { state: 'FAILED', message: 'Stopped' });
      orders.open();
      await service.waitForJobs();

      await expect(getJob(jobId)).resolves.toMatchObject({
        state: 'FAILED',
        part: 'ORDERS',
        message: 'Stopped',
        pagesRead: 2,
        savedCount: 1,
        notSaved: [],
      });
      expect(Logger.prototype.error).not.toHaveBeenCalled();
      expect(logged()).toContainEqual(
        expect.stringMatching(/^Order sync job "#1" ended before its sync/),
      );
    });

    it('should not become DONE if it was marked as failed after the last page', async () => {
      withSyncSession.mockImplementationOnce(async () => {
        Object.assign(tables.jobs[0], { state: 'FAILED', message: 'Stopped' });
      });
      const { jobId } = await start();
      await service.waitForJobs();

      await expect(getJob(jobId)).resolves.toMatchObject({
        state: 'FAILED',
        message: 'Stopped',
      });
    });
  });

  describe('a job that has saved no page for longer than the limit', () => {
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);
    const addJob = async (
      accessKeyId: number,
      seconds: number,
      data: object = {},
    ) => {
      const { id } = await table.create({
        data: { userId, accessKeyId, updatedAt: ago(seconds), ...data },
      });
      return id;
    };
    const DEAD = LIMIT_SECONDS + 5;
    const LIVE = LIMIT_SECONDS - 5;
    const states = () => tables.jobs.map(({ state }) => state);

    it('should become FAILED, with an end time and a message', async () => {
      await addJob(7, DEAD, { pagesRead: 3 });
      await addJob(8, DEAD, { userId: userId + 1 });

      await service.failDeadJobs();

      for (const row of tables.jobs) {
        expect(row).toMatchObject({
          state: 'FAILED',
          endedAt: expect.any(Date),
          message: DEAD_JOB_MESSAGE,
        });
      }
      expect(tables.jobs[0].pagesRead).toBe(3);
    });

    it('should be the only one marked', async () => {
      await addJob(7, LIVE);
      await addJob(8, DEAD, { state: 'DONE' });
      await addJob(9, DEAD, { state: 'FAILED', message: 'Stopped' });
      const before = tables.jobs.map((row) => ({ ...row }));

      await service.failDeadJobs();

      expect(tables.jobs).toEqual(before);
    });

    it('should be replaced when its key is synced again', async () => {
      await addJob(7, DEAD);
      await addJob(8, DEAD);

      await expect(start()).resolves.toEqual({ jobId: 3 });

      // Not the one of the other key
      expect(states()).toEqual(['FAILED', 'RUNNING', 'RUNNING']);
      expect(tables.jobs[0].message).toBe(DEAD_JOB_MESSAGE);
    });

    it('should still answer 409 for a job that is younger', async () => {
      const jobId = await addJob(7, LIVE);

      const error = await failureOf(start());

      expect(error.getResponse()).toMatchObject({ statusCode: 409, jobId });
      expect(states()).toEqual(['RUNNING']);
    });

    it('should be FAILED when its user asks for it', async () => {
      const jobId = await addJob(7, DEAD);
      await addJob(8, DEAD);

      await expect(
        service.getJob(userId + 1, String(jobId)),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(states()).toEqual(['RUNNING', 'RUNNING']);

      await expect(getJob(jobId)).resolves.toMatchObject({
        state: 'FAILED',
        endedAt: expect.any(Date),
        message: DEAD_JOB_MESSAGE,
      });
      expect(states()).toEqual(['FAILED', 'RUNNING']);
    });
  });
});
