import { PrismaClientKnownRequestError } from '@prisma/client/runtime/client';
import { PrismaService } from '@prismaModule/prisma.service';

type Row = Record<string, any>;

export const duplicateRow = () =>
  new PrismaClientKnownRequestError('a duplicate row', {
    code: 'P2002',
    clientVersion: '0',
  });

/**
 * The tables that an order sync uses, in memory, for the unit tests: with the unique indexes of
 * the migrations, Prisma's `updatedAt`, and transactions that undo their changes if they fail.
 * Only what the sync asks of Prisma works. Each method is a `jest.fn()`.
 */
export function syncTables() {
  const jobs: Row[] = [];
  const progress: Row[] = [];
  const orders: Row[] = [];
  let lastId = 0;
  let lastJobId = 0;

  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([column, value]) => {
      if (column === 'OR') {
        return value.some((other: Row) => matches(row, other));
      }
      if (column === 'job') {
        return matches(
          jobs.find(({ id }) => id === row.jobId),
          value,
        );
      }
      if (value?.lt instanceof Date) {
        return row[column] < value.lt;
      }
      return value?.in ? value.in.includes(row[column]) : row[column] === value;
    });
  const change = (row: Row, data: Row) => {
    row.updatedAt = new Date();
    for (const [column, value] of Object.entries(data)) {
      row[column] =
        value?.increment === undefined ? value : row[column] + value.increment;
    }
  };
  const nextId = () => (lastId += 1);

  const orderSyncJob = {
    create: jest.fn(async ({ data }: Row) => {
      const running = { accessKeyId: data.accessKeyId, state: 'RUNNING' };
      if (jobs.some((row) => matches(row, running))) {
        throw duplicateRow();
      }
      const row: Row = {
        id: (lastJobId += 1),
        state: 'RUNNING',
        startedAt: new Date(),
        updatedAt: new Date(),
        endedAt: null,
        part: null,
        pagesRead: 0,
        savedCount: 0,
        skippedCount: 0,
        notSaved: [],
        message: null,
        ...data,
      };
      jobs.push(row);
      return { ...row };
    }),
    findFirst: jest.fn(async ({ where }: Row) => {
      const row = jobs.find((job) => matches(job, where));
      return row ? { ...row } : null;
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const found = jobs.filter((row) => matches(row, where));
      found.forEach((row) => change(row, data));
      return { count: found.length };
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const found = jobs.filter((row) => matches(row, where));
      found.forEach((row) => jobs.splice(jobs.indexOf(row), 1));
      return { count: found.length };
    }),
  };
  const syncProgress = {
    create: jest.fn(async ({ data }: Row) => {
      const row = {
        id: nextId(),
        reachedBackTo: null as Date | null,
        finishedAt: null as Date | null,
        ...data,
      };
      progress.push(row);
      return { ...row };
    }),
    update: jest.fn(async ({ where, data }: Row) => {
      const row = progress.find(({ id }) => id === where.id);
      change(row, data);
      return { ...row };
    }),
    findMany: jest.fn(async ({ where }: Row) =>
      progress
        .filter((row) => matches(row, where))
        .map((row) => ({
          ...row,
          job: jobs.find(({ id }) => id === row.jobId),
        })),
    ),
  };
  const order = {
    findMany: jest.fn(async ({ where }: Row) =>
      orders.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    ),
    createMany: jest.fn(async ({ data, skipDuplicates }: Row) => {
      let count = 0;
      for (const row of data as Row[]) {
        const { userId, orderId, exchange } = row;
        if (orders.some((o) => matches(o, { userId, orderId, exchange }))) {
          if (!skipDuplicates) {
            throw duplicateRow();
          }
          continue;
        }
        orders.push({ id: nextId(), ...row });
        count += 1;
      }
      return { count };
    }),
  };
  // The one statement written by hand, which appends to the job's list
  const $executeRaw = jest.fn(
    async (_sql: TemplateStringsArray, notSaved: string, jobId: number) => {
      const job = jobs.find(({ id }) => id === jobId);
      job.notSaved = [...job.notSaved, ...JSON.parse(notSaved)];
      return 1;
    },
  );
  const $transaction = jest.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async (work: (tx: object) => Promise<unknown>, _options?: Row) => {
      const tables = [jobs, progress, orders];
      const before = tables.map((rows) => rows.map((row) => ({ ...row })));
      try {
        return await work({ orderSyncJob, syncProgress, order, $executeRaw });
      } catch (error) {
        tables.forEach((rows, i) => rows.splice(0, rows.length, ...before[i]));
        throw error;
      }
    },
  );

  return {
    jobs,
    progress,
    orders,
    orderSyncJob,
    syncProgress,
    order,
    $transaction,
    // The orders are not here: a sync may use them only through a transaction
    prisma: {
      orderSyncJob,
      syncProgress,
      $transaction,
    } as unknown as PrismaService,
  };
}
