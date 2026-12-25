import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { lastValueFrom } from 'rxjs';
import {
  AccessKey,
  OrderSyncJobStateEnum,
  Prisma,
} from '@/generated/prisma/client';
import { SyncMode } from '@lib/exchange/exchange.base';
import { describeError } from '@lib/exchange/shared/key-check';
import { OrderService } from '@order/order.service';
import { PrismaService } from '@prismaModule/prisma.service';

type OrderSync = Awaited<ReturnType<OrderService['syncOrders']>>;

// How often a job is inserted, if the job that is in its way ends before it can be named
const MAX_CLAIMS = 3;

// The largest value of the id column
const MAX_ID = 2 ** 31 - 1;

const INTERRUPTED_MESSAGE = 'The app stopped during this sync. Start it again.';

/**
 * Runs an order sync in the background, inside this process, with a row in the database for its
 * state. The sync itself is `OrderService.syncOrders`.
 */
@Injectable()
export class OrderSyncJobService {
  private readonly logger = new Logger(OrderSyncJobService.name);
  // The jobs that run now. None of these promises rejects (see `run`)
  private readonly running = new Set<Promise<void>>();

  constructor(
    private prisma: PrismaService,
    private orderService: OrderService,
  ) {}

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
    const job =
      id > 0 && id <= MAX_ID
        ? await this.prisma.orderSyncJob.findFirst({ where: { userId, id } })
        : null;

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
   * End the jobs that a stop of the API left RUNNING, so that their keys can be synced again.
   *
   * It takes every RUNNING job for one of those, so it is only for the start of the HTTP API,
   * before it takes requests. A failure is thrown: without this, such a key stays locked.
   */
  async failInterruptedJobs(): Promise<void> {
    const { count } = await this.prisma.orderSyncJob.updateMany({
      where: { state: OrderSyncJobStateEnum.RUNNING },
      data: {
        state: OrderSyncJobStateEnum.FAILED,
        endedAt: new Date(),
        message: INTERRUPTED_MESSAGE,
      },
    });
    if (count > 0) {
      this.logger.warn(
        `Marked ${count} order sync job(s) as failed: the app stopped while they ran`,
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

  /** Remove a job whose sync did not start. Never throws: the caller answers its own error */
  private async remove(jobId: number): Promise<void> {
    try {
      await this.prisma.orderSyncJob.deleteMany({ where: { id: jobId } });
    } catch (error) {
      this.logFailedWrite(`Could not remove order sync job "#${jobId}"`, error);
    }
  }

  /**
   * Run the sync to its end and save the result. Never rejects, as nobody waits for it but
   * `waitForJobs`.
   *
   * @param getPagesRead Gives the pages read, after the last write of them
   */
  private async run(
    jobId: number,
    sync: OrderSync,
    getPagesRead: () => Promise<number>,
  ): Promise<void> {
    let end: Prisma.OrderSyncJobUpdateManyMutationInput;
    try {
      const { saved, skipped, notSaved } = await lastValueFrom(sync);
      end = {
        state: OrderSyncJobStateEnum.DONE,
        savedCount: saved.count,
        skippedCount: skipped.count,
        notSaved: notSaved.orders.map((order) => ({ ...order })),
      };
    } catch (error) {
      // `syncOrders` has logged the error, and made an HTTP exception of one that the user can
      // act on. The text of any other is not for the user
      end = {
        state: OrderSyncJobStateEnum.FAILED,
        message:
          error instanceof HttpException
            ? error.message
            : 'Internal server error',
      };
      this.logger.error(
        `Order sync job "#${jobId}" failed: ${describeError(error).description}`,
      );
    }

    const pagesRead = await getPagesRead();
    try {
      await this.updateRunning(jobId, {
        ...end,
        pagesRead,
        endedAt: new Date(),
      });
    } catch (error) {
      this.logFailedWrite(
        `Could not save the end of order sync job "#${jobId}"`,
        error,
      );
    }
  }

  /** Save the pages read so far. Never throws: the sync does not need them */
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

  /** Update a job only while it is RUNNING: one that has been marked as failed stays so */
  private async updateRunning(
    jobId: number,
    data: Prisma.OrderSyncJobUpdateManyMutationInput,
  ): Promise<void> {
    await this.prisma.orderSyncJob.updateMany({
      where: { id: jobId, state: OrderSyncJobStateEnum.RUNNING },
      data,
    });
  }

  /** Only the class and code: a database error may quote the values that it was to write */
  private logFailedWrite(message: string, error: unknown) {
    this.logger.error(`${message}: ${describeError(error).description}`);
  }
}
