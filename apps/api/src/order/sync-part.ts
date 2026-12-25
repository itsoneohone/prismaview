import { Logger } from '@nestjs/common';
import {
  OrderSyncJobStateEnum,
  Prisma,
  SyncPartEnum,
} from '@/generated/prisma/client';
import { Period, SyncRow } from '@lib/exchange/exchange.base';
import { coveredPeriods, uncoveredPeriods } from '@order/sync-periods';
import { PrismaService } from '@prismaModule/prisma.service';

/** The words for a part in the messages and the log */
export const PART_NAMES: Record<SyncPartEnum, string> = {
  ORDERS: 'orders',
  TRADES: 'trades',
  LEDGER: 'ledger',
};

// The time limit of the transaction that saves one page. Prisma's default is 5 seconds
const SAVE_TIMEOUT_MS = 30_000;

/** The job of a sync has ended before the sync did, so the sync may save nothing more */
export class SyncJobEndedError extends Error {}

/** A row of the exchange that a sync did not save, and why */
export interface NotSavedOrder {
  orderId: string;
  reason: string;
}

/** What a sync did with the rows of one page */
export interface PageResult {
  savedCount: number;
  skippedCount: number;
  // To look into: each is a kind of row that the app does not handle yet
  notSaved: NotSavedOrder[];
}

/** Saves the rows of one page. Every query in it must go through `tx` */
export type PageSaver<T> = (
  tx: Prisma.TransactionClient,
  rows: SyncRow<T>[],
) => Promise<PageResult>;

/**
 * Update a job only while it is RUNNING: one that has been marked as failed stays so.
 *
 * @returns whether it was RUNNING
 */
export async function updateRunningJob(
  db: Prisma.TransactionClient,
  jobId: number,
  data: Prisma.OrderSyncJobUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await db.orderSyncJob.updateMany({
    where: { id: jobId, state: OrderSyncJobStateEnum.RUNNING },
    data,
  });
  return count > 0;
}

/** Give the periods of a part, up to `end`, that no sync of this key has read yet */
export async function findUnreadPeriods(
  db: Prisma.TransactionClient,
  accessKey: { id: number; userId: number },
  part: SyncPartEnum,
  end: Date,
): Promise<Period[]> {
  const rows = await db.syncProgress.findMany({
    where: {
      part,
      job: { accessKeyId: accessKey.id, userId: accessKey.userId },
    },
    select: {
      periodStart: true,
      periodEnd: true,
      reachedBackTo: true,
      finishedAt: true,
      job: { select: { startedAt: true } },
    },
  });
  return uncoveredPeriods(coveredPeriods(rows), end.getTime());
}

/**
 * Read one part of the user's history, period by period and page by page, and save each page with
 * how far the reading has got. This is the same for every part and mode; only `readPages` and
 * `savePage` differ from part to part.
 *
 * Every write is a transaction whose first statement updates the job, if it is still RUNNING. That
 * locks the job's row, so nobody can mark it as failed in between, and moves its `updatedAt`. If
 * it is not RUNNING, nothing is written and this throws a `SyncJobEndedError`.
 *
 * @param readPages Gives the pages of a period one at a time, the next one only when it is asked
 * for, so that no more than one is held in memory
 */
export async function syncPart<T>(
  prisma: PrismaService,
  {
    jobId,
    part,
    periods,
    readPages,
    savePage,
  }: {
    jobId: number;
    part: SyncPartEnum;
    periods: Period[];
    readPages: (period: Period) => AsyncIterable<SyncRow<T>[]>;
    savePage: PageSaver<T>;
  },
): Promise<void> {
  const whileRunning = <R>(
    data: Prisma.OrderSyncJobUpdateManyMutationInput,
    work: (tx: Prisma.TransactionClient) => Promise<R>,
  ) =>
    prisma.$transaction(
      async (tx) => {
        if (!(await updateRunningJob(tx, jobId, data))) {
          throw new SyncJobEndedError();
        }
        return work(tx);
      },
      { timeout: SAVE_TIMEOUT_MS },
    );

  // Also if there is nothing to read, so that a failure is never put down to the part before
  await whileRunning({ part }, async () => undefined);

  for (const period of periods) {
    const { id } = await whileRunning({ part }, (tx) =>
      tx.syncProgress.create({
        data: {
          jobId,
          part,
          periodStart: new Date(period.start),
          periodEnd: new Date(period.end),
        },
        select: { id: true },
      }),
    );

    // The time of the oldest row so far. The pages should come newest first, but nothing promises
    // it: a row newer than this proves that they do not, and that any time may still have rows
    let oldest = Infinity;
    let isNewestFirst = true;

    for await (const rows of readPages(period)) {
      const times = rows.map(({ time }) => time);
      if (isNewestFirst && times.some((time) => time > oldest)) {
        isNewestFirst = false;
        new Logger('SyncPart').warn(
          `Order sync job "#${jobId}": the pages of the ${PART_NAMES[part]} do not come newest first. If the sync stops, the next one reads this period again`,
        );
      }
      oldest = Math.min(oldest, ...times);
      const reachedBackTo =
        isNewestFirst && oldest !== Infinity ? new Date(oldest) : null;

      await whileRunning({ pagesRead: { increment: 1 } }, async (tx) => {
        await addToJob(tx, jobId, await savePage(tx, rows));
        await tx.syncProgress.update({
          where: { id },
          data: { reachedBackTo },
        });
      });
    }

    // The whole period is read, in whatever order the rows came
    await whileRunning({ part }, (tx) =>
      tx.syncProgress.update({
        where: { id },
        data: { finishedAt: new Date() },
      }),
    );
  }
}

/** Add what was done with a page to the job. Call it only after the job's row is locked */
async function addToJob(
  tx: Prisma.TransactionClient,
  jobId: number,
  { savedCount, skippedCount, notSaved }: PageResult,
): Promise<void> {
  await tx.orderSyncJob.updateMany({
    where: { id: jobId },
    data: {
      savedCount: { increment: savedCount },
      skippedCount: { increment: skippedCount },
    },
  });
  if (notSaved.length > 0) {
    // Prisma cannot append to a Json column. The database does it, so that the list of the whole
    // sync is never held in memory
    await tx.$executeRaw`
      UPDATE "order_sync_job"
      SET "notSaved" = "notSaved" || ${JSON.stringify(notSaved)}::jsonb
      WHERE "id" = ${jobId}`;
  }
}
