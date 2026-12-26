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
import { AccessKey, OrderSyncJobStateEnum } from '@/generated/prisma/client';
import { SyncMode } from '@lib/exchange/exchange.base';
import { describeError } from '@lib/exchange/shared/key-check';
import { OrderService } from '@order/order.service';
import {
  ORDER_SYNC_TIMEOUT_SETTING,
  parseOrderSyncTimeout,
} from '@order/order-sync-timeout';
import {
  PART_NAMES,
  SyncJobEndedError,
  updateRunningJob,
} from '@order/sync-part';
import { PrismaService } from '@prismaModule/prisma.service';

// How often a job is inserted, if the job that is in its way ends before it can be named
const MAX_CLAIMS = 3;

// The largest value of the id column
const MAX_ID = 2 ** 31 - 1;

// It must fit every cause: a stop of the API, a sync that hangs, a database error. RECENT does not
// bring back a deleted order once its time is covered, so it cannot finish a sync meant for that
const DEAD_JOB_MESSAGE =
  'This sync did not finish. What it saved is kept. Sync again with RECENT to read the rest. If it was to bring back orders you deleted, run it again in the same mode instead.';

/**
 * Runs an order sync in the background, inside this process, with a row in the database for its
 * state. The sync itself is `OrderService.syncOrders`, which saves its pages with that row.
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
  /** A RUNNING job whose `updatedAt` is older than this is dead. Each step that it records moves it */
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
   * Start a sync, and return when its checks have passed, before anything is fetched. A failure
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
    let sync: Awaited<ReturnType<OrderService['syncOrders']>>;

    try {
      sync = await this.orderService.syncOrders(
        userId,
        accessKey,
        syncMode,
        startDate,
        endDate,
        async (startedAt) => {
          jobId = await this.claim(userId, accessKey.id, startedAt);
          return jobId;
        },
      );
    } catch (error) {
      if (jobId !== undefined) {
        await this.remove(jobId);
      }
      throw error;
    }

    const job = this.run(jobId, sync);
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
      part: job.part,
      pagesRead: job.pagesRead,
      savedCount: job.savedCount,
      skippedCount: job.skippedCount,
      savedTradeCount: job.savedTradeCount,
      skippedTradeCount: job.skippedTradeCount,
      marginTradeCount: job.marginTradeCount,
      savedLedgerCount: job.savedLedgerCount,
      skippedLedgerCount: job.skippedLedgerCount,
      notSaved: job.notSaved,
      message: job.message,
    };
  }

  /**
   * End the RUNNING jobs whose `updatedAt` is older than the limit, so that their keys can be
   * synced again. Each step that a job records moves it. If the sync of such a job goes on after
   * all, it saves nothing more (see `syncPart`).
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
        `Marked ${count} order sync job(s) as failed: no page saved for more than ${this.timeoutMs / 1000} seconds`,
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
  private async claim(
    userId: number,
    accessKeyId: number,
    startedAt: Date,
  ): Promise<number> {
    await this.failDeadJobs({ userId, accessKeyId });

    for (let claims = 0; claims < MAX_CLAIMS; claims += 1) {
      try {
        const { id } = await this.prisma.orderSyncJob.create({
          data: { userId, accessKeyId, startedAt },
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
   * Run the sync to its end, and save the end of the job. Never rejects, as nobody waits for it but
   * `waitForJobs`.
   */
  private async run(
    jobId: number,
    sync: Awaited<ReturnType<OrderService['syncOrders']>>,
  ): Promise<void> {
    try {
      const leftOut = await sync();
      const isRunning = await updateRunningJob(this.prisma, jobId, {
        state: OrderSyncJobStateEnum.DONE,
        part: null,
        message: leftOut ?? null,
        endedAt: new Date(),
      });
      if (!isRunning) {
        throw new SyncJobEndedError();
      }
    } catch (error) {
      if (error instanceof SyncJobEndedError) {
        this.logger.warn(
          `Order sync job "#${jobId}" ended before its sync did, so the sync has stopped`,
        );
        return;
      }
      this.logger.error(
        `Order sync job "#${jobId}" failed: ${describeError(error).description}`,
      );
      await this.saveFailure(jobId, error);
    }
  }

  /**
   * End a job as FAILED, with the part that failed in the message. Never throws: if this cannot be
   * saved, the job stays RUNNING until `failDeadJobs` ends it.
   */
  private async saveFailure(jobId: number, error: unknown): Promise<void> {
    // `syncOrders` has logged the error, and made an HTTP exception of one that the user can
    // act on. The text of any other is not for the user
    const reason =
      error instanceof HttpException ? error.message : 'Internal server error';
    try {
      const job = await this.prisma.orderSyncJob.findFirst({
        where: { id: jobId },
        select: { part: true },
      });
      await updateRunningJob(this.prisma, jobId, {
        state: OrderSyncJobStateEnum.FAILED,
        // No part if it failed before the first one, while it loaded the exchange's markets
        message: job?.part
          ? `The sync of the ${PART_NAMES[job.part]} failed. ${reason}`
          : reason,
        endedAt: new Date(),
      });
    } catch (writeError) {
      this.logFailedWrite(
        `Could not save the end of order sync job "#${jobId}"`,
        writeError,
      );
    }
  }

  /** Only the class and code: a database error may quote the values that it was to write */
  private logFailedWrite(message: string, error: unknown) {
    this.logger.error(`${message}: ${describeError(error).description}`);
  }
}
