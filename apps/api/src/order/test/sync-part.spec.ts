import { Logger } from '@nestjs/common';
import { SyncPartEnum } from '@/generated/prisma/client';
import { Period, SyncRow } from '@lib/exchange/exchange.base';
import { syncTables } from '@order/stubs/sync-tables';
import {
  findUnreadPeriods,
  PageSaver,
  SyncJobEndedError,
  syncPart,
} from '@order/sync-part';
import { SYNC_OVERLAP_MS } from '@order/sync-periods';

const accessKey = { id: 7, userId: 1 };
// Long after the times of the rows below
const now = new Date(10_000 + SYNC_OVERLAP_MS);
const all: Period = { start: 0, end: 10_000 };

const rowsAt = (...times: number[]): SyncRow[] =>
  times.map((time) => ({ id: `row-${time}`, time, value: time }));

describe('syncPart', () => {
  let tables: ReturnType<typeof syncTables>;
  let saved: string[][];
  let warn: jest.SpyInstance;

  const savePage: PageSaver<unknown> = async (_tx, rows) => {
    saved.push(rows.map(({ id }) => id));
    return { savedCount: rows.length, skippedCount: 0, notSaved: [] };
  };
  const pages = (...list: (number[] | Error)[]) =>
    async function* () {
      for (const page of list) {
        if (page instanceof Error) {
          throw page;
        }
        yield rowsAt(...page);
      }
    };
  const startJob = async (startedAt = now) => {
    tables.jobs.forEach((job) => {
      job.state = 'FAILED';
    });
    const { id } = await tables.orderSyncJob.create({
      data: { userId: accessKey.userId, accessKeyId: accessKey.id, startedAt },
    });
    return id as number;
  };
  const sync = async (
    readPages: (period: Period) => AsyncIterable<SyncRow[]>,
    options: Partial<Parameters<typeof syncPart>[1]> = {},
  ) =>
    syncPart(tables.prisma, {
      jobId: options.jobId ?? (await startJob()),
      part: SyncPartEnum.ORDERS,
      periods: [all],
      readPages,
      savePage,
      ...options,
    });
  const unread = (part: SyncPartEnum = SyncPartEnum.ORDERS, key = accessKey) =>
    findUnreadPeriods(tables.prisma, key, part, new Date(all.end));
  const stop = new Error('stop');

  beforeEach(() => {
    tables = syncTables();
    saved = [];
    warn = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should save each page before it asks for the next one, with the job and the progress', async () => {
    const states: object[] = [];
    const look = () => {
      const { part, pagesRead, savedCount } = tables.jobs[0];
      const { reachedBackTo, finishedAt } = tables.progress[0];
      states.push({
        part,
        pagesRead,
        savedCount,
        back: reachedBackTo?.getTime(),
        finishedAt,
      });
    };

    await sync(async function* () {
      look();
      yield rowsAt(900, 800);
      look();
      yield rowsAt(700);
      look();
    });
    look();

    const part = 'ORDERS';
    const finishedAt: Date = null;
    expect(states).toEqual([
      { part, pagesRead: 0, savedCount: 0, back: undefined, finishedAt },
      { part, pagesRead: 1, savedCount: 2, back: 800, finishedAt },
      { part, pagesRead: 2, savedCount: 3, back: 700, finishedAt },
      {
        part,
        pagesRead: 2,
        savedCount: 3,
        back: 700,
        finishedAt: expect.any(Date),
      },
    ]);
  });

  it('should first update the job in each transaction', async () => {
    const calls: string[] = [];
    const spy = (name: string, mock: jest.Mock) => {
      const real = mock.getMockImplementation();
      mock.mockImplementation((...args) => {
        calls.push(name);
        return real(...args);
      });
    };
    const jobId = await startJob();
    spy('transaction', tables.$transaction);
    spy('job', tables.orderSyncJob.updateMany);
    spy('progress', tables.syncProgress.create);
    spy('progress', tables.syncProgress.update);

    await sync(pages([900]), {
      jobId,
      savePage: (tx, rows) => {
        calls.push('rows');
        return savePage(tx, rows);
      },
    });

    expect(calls).toEqual([
      ...['transaction', 'job'],
      ...['transaction', 'job', 'progress'],
      ...['transaction', 'job', 'rows', 'job', 'progress'],
      ...['transaction', 'job', 'progress'],
    ]);
  });

  it('should save nothing more, and ask for no other page, once the job is marked as failed', async () => {
    const jobId = await startJob();
    let asked = 0;

    await expect(
      sync(
        async function* () {
          asked += 1;
          yield rowsAt(900);
          asked += 1;
          Object.assign(tables.jobs[0], { state: 'FAILED' });
          yield rowsAt(800);
          asked += 1;
        },
        { jobId },
      ),
    ).rejects.toBeInstanceOf(SyncJobEndedError);

    expect(asked).toBe(2);
    expect(saved).toEqual([['row-900']]);
    expect(tables.jobs[0]).toMatchObject({ pagesRead: 1, savedCount: 1 });
    expect(await unread()).toEqual([{ start: 0, end: 900 }]);
  });

  it('should not mark a period as finished once the job is marked as failed', async () => {
    const jobId = await startJob();

    await expect(
      sync(
        async function* () {
          yield rowsAt(900);
          Object.assign(tables.jobs[0], { state: 'FAILED' });
        },
        { jobId },
      ),
    ).rejects.toBeInstanceOf(SyncJobEndedError);

    expect(tables.progress[0].finishedAt).toBeNull();
  });

  it('should undo the whole page if its progress cannot be saved', async () => {
    const jobId = await startJob();
    tables.syncProgress.update.mockRejectedValueOnce(stop);

    await expect(sync(pages([900]), { jobId })).rejects.toBe(stop);

    expect(tables.jobs[0]).toMatchObject({ pagesRead: 0, savedCount: 0 });
    expect(await unread()).toEqual([all]);
  });

  it('should add up the counts and the list of what was not saved over pages and periods', async () => {
    await sync(pages([900], [800]), {
      periods: [
        { start: 500, end: 1000 },
        { start: 0, end: 100 },
      ],
      savePage: async (_tx, [{ id }]) => ({
        savedCount: 2,
        skippedCount: 3,
        notSaved: [{ orderId: id, reason: 'odd' }],
      }),
    });

    expect(tables.jobs[0]).toMatchObject({
      pagesRead: 4,
      savedCount: 8,
      skippedCount: 12,
      notSaved: ['row-900', 'row-800', 'row-900', 'row-800'].map((orderId) => ({
        orderId,
        reason: 'odd',
      })),
    });
  });

  it.each([
    ['no page', pages()],
    ['only an empty page', pages([])],
  ])('should end a period with %s as finished', async (_name, readPages) => {
    await sync(readPages);

    expect(tables.progress).toEqual([
      expect.objectContaining({
        reachedBackTo: null,
        finishedAt: expect.any(Date),
      }),
    ]);
    expect(await unread()).toEqual([]);
  });

  it('should set the part of the job also if there is no period to read', async () => {
    await sync(pages([900]), { periods: [], part: SyncPartEnum.TRADES });

    expect(tables.jobs[0].part).toBe('TRADES');
    expect(saved).toEqual([]);
    expect(tables.progress).toEqual([]);
  });

  describe('that stops in the middle of a period', () => {
    it.each<[string, (number[] | Error)[], Period[]]>([
      ['before its first page', [stop], [all]],
      ['after an empty page', [[], stop], [all]],
      // More rows of the time 800 may be on the next page
      ['after a page', [[900, 800], stop], [{ start: 0, end: 800 }]],
      [
        'after a page whose rows are in another order',
        [[800, 900, 850], stop],
        [{ start: 0, end: 800 }],
      ],
      [
        'after a page that begins at the time where the last one ended',
        [[900, 800], [800, 700], stop],
        [{ start: 0, end: 700 }],
      ],
      ['after a last empty page', [[900], [], stop], [{ start: 0, end: 900 }]],
    ])('should leave the rest unread: %s', async (_name, list, expected) => {
      await expect(sync(pages(...list))).rejects.toBe(stop);

      expect(await unread()).toEqual(expected);
      expect(warn).not.toHaveBeenCalled();
    });

    it('should be finished by a sync of what is unread', async () => {
      await expect(sync(pages([900, 800], stop))).rejects.toBe(stop);
      const asked: Period[] = [];

      await sync(
        async function* (period) {
          asked.push(period);
          yield rowsAt(800, 700);
        },
        { periods: await unread() },
      );

      expect(asked).toEqual([{ start: 0, end: 800 }]);
      expect(await unread()).toEqual([]);
    });
  });

  describe('whose pages do not come newest first', () => {
    const odd = [[900, 500], [700, 400], [300], [200, 350]];

    it('should save every row, but claim nothing of the period from then on, and warn once', async () => {
      await expect(sync(pages(...odd, stop))).rejects.toBe(stop);

      expect(saved.flat()).toHaveLength(7);
      expect(tables.progress[0].reachedBackTo).toBeNull();
      expect(await unread()).toEqual([all]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('should claim nothing also if the page that shows it cannot be saved', async () => {
      await expect(
        sync(pages([900, 800], [850]), {
          savePage: async (tx, rows) => {
            if (rows[0].time === 850) {
              throw stop;
            }
            return savePage(tx, rows);
          },
        }),
      ).rejects.toBe(stop);

      expect(saved).toEqual([['row-900', 'row-800']]);
      expect(await unread()).toEqual([all]);
    });

    it('should cover the period once the last page is saved', async () => {
      await sync(pages(...odd));

      expect(await unread()).toEqual([]);
    });

    it('should start afresh with the next period', async () => {
      const periods = [
        { start: 5000, end: 10_000 },
        { start: 0, end: 4999 },
      ];
      await expect(
        sync(
          ({ start }) =>
            start > 0
              ? pages([9000, 8000], [8500])()
              : pages([4000, 3000], stop)(),
          { periods },
        ),
      ).rejects.toBe(stop);

      expect(await unread()).toEqual([{ start: 0, end: 3000 }]);
    });
  });

  it('should look only at the progress of the same key and part', async () => {
    await sync(pages([900]));

    expect(await unread()).toEqual([]);
    expect(await unread(SyncPartEnum.TRADES)).toEqual([all]);
    expect(await unread(undefined, { ...accessKey, id: 8 })).toEqual([all]);
    expect(await unread(undefined, { ...accessKey, userId: 2 })).toEqual([all]);
  });
});
