import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { lastValueFrom } from 'rxjs';
import {
  AccessKey,
  OrderSyncJobStateEnum,
  Prisma,
} from '@/generated/prisma/client';
import { SyncMode } from '@lib/exchange/exchange.base';
import { describeError } from '@lib/exchange/shared/key-check';
import {
  OrderService,
  SyncJobEndedError,
  SyncResult,
} from '@order/order.service';
import {
  ORDER_SYNC_TIMEOUT_SETTING,
  parseOrderSyncTimeout,
} from '@order/order-sync-timeout';
import { PrismaService } from '@prismaModule/prisma.service';

type OrderSync = Awaited<ReturnType<OrderService['syncOrders']>>;

// How often a job is inserted, if the job that is in its way ends before it can be named
const MAX_CLAIMS = 3;

// The largest value of the id column
const MAX_ID = 2 ** 31 - 1;

// The time limit of the transaction that saves the orders and the end of a job. Prisma's default
// of 5 seconds can be too short for a first sync of thousands of orders
const SAVE_TIMEOUT_MS = 30_000;

// It must fit every cause: a stop of the API, a sync that hangs, a database error
const DEAD_JOB_MESSAGE =
  'This sync did not finish, and saved no orders. Start it again.';

/**
 * Runs an order sync in the background, inside this process, with a row in the database for its
 * state. The sync itself is `OrderService.syncOrders`.
 *
 * A job can be left RUNNING with no sync behind it, which blocks its key. `failDeadJobs` ends such
 * a job when the key is synced again, when the job is asked for, and once after the HTTP API
 * starts (see `AppModule`).
 */
@Injectable()
export class OrderSyncJobService {
  private readonly logger = new Logger(OrderSyncJobService.name);
  // The jobs that run now. None of these promises rejects (see `run`)
  private readonly running = new Set<Promise<void>>();
  /** A RUNNING job that has read no page for longer than this is dead */
  readonly timeoutMs: number;

  constructor(
    private prisma: PrismaService,
    private orderService: OrderService,
    config: ConfigService,
  ) {
    this.timeoutMs =
      parseOrderSyncTimeout(config.get(ORDER_SYNC_TIMEOUT_SETTING)) * 1000;
  }

  /**
   * Start a sync, and return when its checks have passed, before any order is fetched. A failure
   * until then is thrown as it is and leaves no job. One after it ends the job as FAILED.
   *
   * @returns the id to ask for the job's state with
   */
  async start(
    userId: number,
    accessKey: AccessKey,
    syncMode: SyncMode,
    startDate?: Date,
    endDate?: Date,
  ): Promise<{ jobId: number }> {
    let jobId: number | undefined;
    let pagesRead = 0;
    // One write at a time, so that a late one cannot undo a newer one
    let pagesSaved = Promise.resolve();
    let sync: OrderSync;

    try {
      sync = await this.orderService.syncOrders(
        userId,
        accessKey,
        syncMode,
        startDate,
        endDate,
        {
          claim: async () => {
            jobId = await this.claim(userId, accessKey.id);
          },
          onPage: () => {
            pagesRead += 1;
            const pages = pagesRead;
            pagesSaved = pagesSaved.then(() => this.savePages(jobId, pages));
          },
          save: async (insert) => {
            // Not inside the transaction, whose lock on the row a late write would wait for
            await pagesSaved;
            return this.saveOrdersAndEnd(jobId, pagesRead, insert);
          },
        },
      );
    } catch (error) {
      if (jobId !== undefined) {
        await this.remove(jobId);
      }
      throw error;
    }

    const job = this.run(jobId, sync, async () => {
      await pagesSaved;
      return pagesRead;
    });
    this.running.add(job);
    void job.then(() => this.running.delete(job));

    return { jobId };
  }

  /**
   * Get the state of a job of the user. A `jobId` that cannot be an id is answered like the id of
   * a job that does not exist.
   */
  async getJob(userId: number, jobId: string) {
    const id = /^\d+$/.test(jobId) ? Number(jobId) : 0;
    if (id < 1 || id > MAX_ID) {
      throw new NotFoundException('Resource does not exist');
    }

    await this.failDeadJobs({ userId, id });
    const job = await this.prisma.orderSyncJob.findFirst({
      where: { userId, id },
    });
    if (!job) {
      throw new NotFoundException('Resource does not exist');
    }

    return {
      jobId: job.id,
      state: job.state,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      pagesRead: job.pagesRead,
      savedCount: job.savedCount,
      skippedCount: job.skippedCount,
      notSaved: job.notSaved,
      message: job.message,
    };
  }

  /**
   * End the jobs that are RUNNING but have read no page for longer than the limit, so that their
   * keys can be synced again. If the sync of such a job goes on after all, it saves nothing (see
   * `saveOrdersAndEnd`).
   *
   * @param only Narrows it to the jobs of a key, or to one job. Without it, every job is checked
   */
  async failDeadJobs(
    only: { userId?: number; accessKeyId?: number; id?: number } = {},
  ): Promise<void> {
    // `updatedAt` is written by Prisma from the clock of this process too, not the database's
    const now = new Date();
    const { count } = await this.prisma.orderSyncJob.updateMany({
      where: {
        ...only,
        state: OrderSyncJobStateEnum.RUNNING,
        updatedAt: { lt: new Date(now.getTime() - this.timeoutMs) },
      },
      data: {
        state: OrderSyncJobStateEnum.FAILED,
        endedAt: now,
        message: DEAD_JOB_MESSAGE,
      },
    });
    if (count > 0) {
      this.logger.warn(
        `Marked ${count} order sync job(s) as failed: no page read for more than ${this.timeoutMs / 1000} seconds`,
      );
    }
  }

  /** Wait until every job that runs now has ended and its state is saved. Only the tests need it */
  async waitForJobs(): Promise<void> {
    await Promise.all(this.running);
  }

  /**
   * Insert the RUNNING job of an access key, or answer 409 with the id of the one it has. The
   * unique index on the running job of a key decides, as a look at the table first would let two
   * requests at the same moment both pass.
   */
  private async claim(userId: number, accessKeyId: number): Promise<number> {
    await this.failDeadJobs({ userId, accessKeyId });

    for (let claims = 0; claims < MAX_CLAIMS; claims += 1) {
      try {
        const { id } = await this.prisma.orderSyncJob.create({
          data: { userId, accessKeyId },
        });
        return id;
      } catch (error) {
        const isRunning =
          error instanceof PrismaClientKnownRequestError &&
          error.code === 'P2002';
        if (!isRunning) {
          throw error;
        }
      }

      const job = await this.prisma.orderSyncJob.findFirst({
        where: { userId, accessKeyId, state: OrderSyncJobStateEnum.RUNNING },
      });
      if (job) {
        // An object replaces the whole body, so it repeats the usual fields
        throw new ConflictException({
          statusCode: HttpStatus.CONFLICT,
          error: 'Conflict',
          message: 'A sync of this access key is already running.',
          jobId: job.id,
        });
      }
      // It has just ended, so the key is free again
    }
    throw new Error('Could not start an order sync job');
  }

  /**
   * Remove a job whose sync did not start. Never throws, as the caller answers its own error: a
   * job that cannot be removed stays RUNNING until `failDeadJobs` ends it.
   */
  private async remove(jobId: number): Promise<void> {
    try {
      await this.prisma.orderSyncJob.deleteMany({ where: { id: jobId } });
    } catch (error) {
      this.logFailedWrite(`Could not remove order sync job "#${jobId}"`, error);
    }
  }

  /**
   * Run the sync to its end. It saves its orders and the end of the job itself (see
   * `saveOrdersAndEnd`), so only a failure is saved here. Never rejects, as nobody waits for it
   * but `waitForJobs`.
   *
   * @param getPagesRead Gives the pages read, after the last write of them
   */
  private async run(
    jobId: number,
    sync: OrderSync,
    getPagesRead: () => Promise<number>,
  ): Promise<void> {
    try {
      await lastValueFrom(sync);
    } catch (error) {
      if (error instanceof SyncJobEndedError) {
        this.logger.warn(
          `Order sync job "#${jobId}" ended before its sync did, so the sync saved nothing`,
        );
        return;
      }
      this.logger.error(
        `Order sync job "#${jobId}" failed: ${describeError(error).description}`,
      );
      await this.saveFailure(jobId, error, await getPagesRead());
    }
  }

  /**
   * Save the orders of a sync and the DONE of its job, both or neither. If the job is no longer
   * RUNNING, nothing is saved.
   *
   * The first statement is a write, not a read: it locks the row until the end, so that
   * `failDeadJobs` cannot mark the job in between. Every query in here must go through `tx`.
   */
  private saveOrdersAndEnd(
    jobId: number,
    pagesRead: number,
    insert: (db: Prisma.TransactionClient) => Promise<SyncResult>,
  ): Promise<SyncResult> {
    return this.prisma.$transaction(
      async (tx) => {
        const isRunning = await this.updateRunning(
          jobId,
          { state: OrderSyncJobStateEnum.DONE, pagesRead },
          tx,
        );
        if (!isRunning) {
          throw new SyncJobEndedError();
        }

        const result = await insert(tx);
        await tx.orderSyncJob.updateMany({
          where: { id: jobId },
          data: {
            endedAt: new Date(),
            savedCount: result.saved.count,
            skippedCount: result.skipped.count,
            notSaved: result.notSaved.orders.map((order) => ({ ...order })),
          },
        });
        return result;
      },
      { timeout: SAVE_TIMEOUT_MS },
    );
  }

  /**
   * End a job as FAILED. Never throws: if this cannot be saved, the job stays RUNNING until
   * `failDeadJobs` ends it.
   */
  private async saveFailure(
    jobId: number,
    error: unknown,
    pagesRead: number,
  ): Promise<void> {
    try {
      await this.updateRunning(jobId, {
        state: OrderSyncJobStateEnum.FAILED,
        // `syncOrders` has logged the error, and made an HTTP exception of one that the user can
        // act on. The text of any other is not for the user
        message:
          error instanceof HttpException
            ? error.message
            : 'Internal server error',
        pagesRead,
        endedAt: new Date(),
      });
    } catch (writeError) {
      this.logFailedWrite(
        `Could not save the end of order sync job "#${jobId}"`,
        writeError,
      );
    }
  }

  /**
   * Save the pages read so far, which also moves the job's `updatedAt`. Never throws: the sync
   * can go on without it
   */
  private async savePages(jobId: number, pagesRead: number): Promise<void> {
    try {
      await this.updateRunning(jobId, { pagesRead });
    } catch (error) {
      this.logFailedWrite(
        `Could not save the pages read by order sync job "#${jobId}"`,
        error,
      );
    }
  }

  /**
   * Update a job only while it is RUNNING: one that has been marked as failed stays so
   *
   * @returns whether it was RUNNING
   */
  private async updateRunning(
    jobId: number,
    data: Prisma.OrderSyncJobUpdateManyMutationInput,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<boolean> {
    const { count } = await db.orderSyncJob.updateMany({
      where: { id: jobId, state: OrderSyncJobStateEnum.RUNNING },
      data,
    });
    return count > 0;
  }

  /** Only the class and code: a database error may quote the values that it was to write */
  private logFailedWrite(message: string, error: unknown) {
    this.logger.error(`${message}: ${describeError(error).description}`);
  }
}
