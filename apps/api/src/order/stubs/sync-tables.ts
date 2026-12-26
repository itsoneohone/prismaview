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
  const trades: Row[] = [];
  const transfers: Row[] = [];
  const ledger: Row[] = [];
  let lastId = 0;
  let lastJobId = 0;

  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([column, value]) => {
      if (column === 'OR') {
        return value.some((other: Row) => matches(row, other));
      }
      if (column === 'AND') {
        return value.every((other: Row) => matches(row, other));
      }
      if (column === 'rawData') {
        const { path, gte = -Infinity, lte = Infinity, lt = Infinity } = value;
        const found = path.reduce(
          (o: Row, key: string) => o?.[key],
          row[column],
        );
        return found >= gte && found <= lte && found < lt;
      }
      if (value?.not !== undefined) {
        return row[column] !== value.not;
      }
      if (value?.gt !== undefined) {
        return row[column] > value.gt;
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
        savedTradeCount: 0,
        skippedTradeCount: 0,
        marginTradeCount: 0,
        savedLedgerCount: 0,
        skippedLedgerCount: 0,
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
    // Rows are stored in the order of their ids
    findMany: jest.fn(async ({ where, take }: Row) =>
      orders
        .filter((row) => matches(row, where))
        .slice(0, take)
        .map((row) => ({ ...row })),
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
  const trade = {
    findMany: jest.fn(async ({ where }: Row) =>
      trades.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    ),
    createMany: jest.fn(async ({ data, skipDuplicates }: Row) => {
      let count = 0;
      for (const row of data as Row[]) {
        const { userId, exchange, symbol, tradeId } = row;
        const key = { userId, exchange, symbol, tradeId };
        if (trades.some((other) => matches(other, key))) {
          if (!skipDuplicates) {
            throw duplicateRow();
          }
          continue;
        }
        trades.push({ id: nextId(), ...row });
        count += 1;
      }
      return { count };
    }),
    create: jest.fn(async ({ data }: Row) => {
      const { count } = await trade.createMany({ data: [data] });
      return { ...trades.at(-count) };
    }),
    update: jest.fn(async ({ where, data }: Row) => {
      const row = trades.find(({ id }) => id === where.id);
      change(row, data);
      return { ...row };
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const found = trades.filter((row) => matches(row, where));
      found.forEach((row) => trades.splice(trades.indexOf(row), 1));
      return { count: found.length };
    }),
  };
  const transfer = {
    findMany: jest.fn(async ({ where }: Row) =>
      transfers.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    ),
    create: jest.fn(async ({ data }: Row) => {
      const { userId, exchange, kind, transferId } = data;
      const key = { userId, exchange, kind, transferId };
      if (transfers.some((other) => matches(other, key))) {
        throw duplicateRow();
      }
      const row = { id: nextId(), ...data };
      transfers.push(row);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const found = transfers.filter((row) => matches(row, where));
      found.forEach((row) => change(row, data));
      return { count: found.length };
    }),
    deleteMany: jest.fn(async ({ where }: Row) => {
      const found = transfers.filter((row) => matches(row, where));
      found.forEach((row) => transfers.splice(transfers.indexOf(row), 1));
      return { count: found.length };
    }),
  };
  const ledgerEntry = {
    findMany: jest.fn(async ({ where, orderBy, take }: Row) => {
      const [column] = Object.keys(orderBy ?? { id: 'asc' });
      return ledger
        .filter((row) => matches(row, where))
        .sort((a, b) => (a[column] < b[column] ? -1 : 1))
        .slice(0, take)
        .map((row) => ({ ...row }));
    }),
    count: jest.fn(
      async ({ where }: Row) =>
        ledger.filter((row) => matches(row, where)).length,
    ),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const found = ledger.filter((row) => matches(row, where));
      found.forEach((row) => change(row, data));
      return { count: found.length };
    }),
    createMany: jest.fn(async ({ data, skipDuplicates }: Row) => {
      let count = 0;
      for (const row of data as Row[]) {
        const { userId, exchange, ledgerId } = row;
        if (ledger.some((o) => matches(o, { userId, exchange, ledgerId }))) {
          if (!skipDuplicates) {
            throw duplicateRow();
          }
          continue;
        }
        ledger.push({
          id: nextId(),
          isBuilt: false,
          builtTradeId: null,
          builtTransferId: null,
          ...row,
        });
        count += 1;
      }
      return { count };
    }),
  };
  // The two statements written by hand: one locks the user, and the other appends to the job's list.
  // Nothing runs at the same time here, so the lock does nothing
  const $executeRaw = jest.fn(
    async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (sql.join().includes('pg_advisory_xact_lock')) {
        return 1;
      }
      const [notSaved, jobId] = values as [string, number];
      const job = jobs.find(({ id }) => id === jobId);
      job.notSaved = [...job.notSaved, ...JSON.parse(notSaved)];
      return 1;
    },
  );
  const $transaction = jest.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    async (work: (tx: object) => Promise<unknown>, _options?: Row) => {
      const tables = [jobs, progress, orders, trades, transfers, ledger];
      const before = tables.map((rows) => rows.map((row) => ({ ...row })));
      try {
        return await work({
          orderSyncJob,
          syncProgress,
          order,
          trade,
          transfer,
          ledgerEntry,
          $executeRaw,
        });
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
    trades,
    transfers,
    ledger,
    orderSyncJob,
    syncProgress,
    order,
    trade,
    transfer,
    ledgerEntry,
    $transaction,
    // The orders, trades, transfers and ledger rows are not here: a sync may use them only through a transaction
    prisma: {
      orderSyncJob,
      syncProgress,
      $transaction,
    } as unknown as PrismaService,
  };
}
