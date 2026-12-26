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

/** An order, a trade or a ledger row that a sync did not save, and why */
export type NotSavedRow =
  | { orderId: string; reason: string }
  | { tradeId: string; reason: string }
  | { ledgerId: string; reason: string };

// Kraken's ids have 19 characters
const SHOWN_ID_LENGTH = 64;

/**
 * Give an id of the exchange as the log and `notSaved` show it: cut if it is very long, as a row can
 * be left out for that very reason.
 */
export const shownId = (id: string): string =>
  id.length > SHOWN_ID_LENGTH
    ? // Without half a character at the end, which PostgreSQL refuses in the list
      `${id.slice(0, SHOWN_ID_LENGTH).replace(/[\uD800-\uDBFF]$/, '')}...`
    : id;

/** The columns of a job that count rows. Each saver adds to those of its own part */
type CountColumn =
  | 'savedCount'
  | 'skippedCount'
  | 'savedTradeCount'
  | 'skippedTradeCount'
  | 'marginTradeCount'
  | 'savedLedgerCount'
  | 'skippedLedgerCount';

/** What a sync did with the rows of one page */
export type PageResult = Partial<Record<CountColumn, number>> & {
  // To look into: each is a kind of row that the app does not handle yet
  notSaved: NotSavedRow[];
};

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

/**
 * Do some work in a transaction whose first statement updates the job, if it is still RUNNING. That
 * locks the job's row, so nobody can mark it as failed in between, and moves its `updatedAt`. If
 * it is not RUNNING, nothing is written and this throws a `SyncJobEndedError`.
 */
export function whileRunning<R>(
  prisma: PrismaService,
  jobId: number,
  data: Prisma.OrderSyncJobUpdateManyMutationInput,
  work: (tx: Prisma.TransactionClient) => Promise<R>,
): Promise<R> {
  return prisma.$transaction(
    async (tx) => {
      if (!(await updateRunningJob(tx, jobId, data))) {
        throw new SyncJobEndedError();
      }
      return work(tx);
    },
    { timeout: SAVE_TIMEOUT_MS },
  );
}

// The first number of the key of the lock below. It only has to differ from that of any other lock
const USER_LOCK = 1;

/**
 * Let no other transaction that calls this for the same user go on until this one ends. Whoever looks
 * for a trade and then stores one, or builds from the ledger, calls it before looking: without it, the
 * syncs of two keys could each miss what the other is about to store.
 *
 * Call it inside `whileRunning`, so that the job's row is always locked first and two syncs cannot
 * wait for each other.
 */
export async function lockUser(
  tx: Prisma.TransactionClient,
  userId: number,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${USER_LOCK}::int, ${userId}::int)`;
}

/**
 * Save one page of rows and what was done with them, only while the job is RUNNING.
 *
 * @param saveProgress What else must be saved with the page, or not at all
 */
export function saveRows<T>(
  prisma: PrismaService,
  jobId: number,
  rows: SyncRow<T>[],
  savePage: PageSaver<T>,
  saveProgress: (tx: Prisma.TransactionClient) => Promise<unknown> = async () =>
    undefined,
): Promise<void> {
  return whileRunning(
    prisma,
    jobId,
    { pagesRead: { increment: 1 } },
    async (tx) => {
      await addToJob(tx, jobId, await savePage(tx, rows));
      await saveProgress(tx);
    },
  );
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
 * Every write goes through `whileRunning`, so a job that has ended meanwhile gets nothing more.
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
  // Also if there is nothing to read, so that a failure is never put down to the part before
  await whileRunning(prisma, jobId, { part }, async () => undefined);

  for (const period of periods) {
    const { id } = await whileRunning(prisma, jobId, { part }, (tx) =>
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
        // Before the page is saved, as that can fail, and the claim of the page before is wrong now
        await whileRunning(prisma, jobId, { part }, (tx) =>
          tx.syncProgress.update({
            where: { id },
            data: { reachedBackTo: null },
          }),
        );
      }
      oldest = Math.min(oldest, ...times);
      const reachedBackTo =
        isNewestFirst && oldest !== Infinity ? new Date(oldest) : null;

      await saveRows(prisma, jobId, rows, savePage, (tx) =>
        tx.syncProgress.update({ where: { id }, data: { reachedBackTo } }),
      );
    }

    // The whole period is read, in whatever order the rows came
    await whileRunning(prisma, jobId, { part }, (tx) =>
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
  { notSaved, ...counts }: PageResult,
): Promise<void> {
  await tx.orderSyncJob.updateMany({
    where: { id: jobId },
    data: Object.fromEntries(
      Object.entries(counts).map(([column, increment]) => [
        column,
        { increment },
      ]),
    ),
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
