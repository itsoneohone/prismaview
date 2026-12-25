import { BadRequestException } from '@nestjs/common';
import { SyncMode } from '@lib/exchange/exchange.base';
import {
  coveredPeriods,
  requestedPeriods,
  StoredProgress,
  SYNC_OVERLAP_MS,
  uncoveredPeriods,
} from '@order/sync-periods';

// A sync long after the periods below, unless a test is about its start
const LATER = SYNC_OVERLAP_MS + 1_000_000;
const row = (
  start: number,
  end: number,
  {
    finished = true,
    back,
    startedAt = LATER,
  }: { finished?: boolean; back?: number; startedAt?: number } = {},
): StoredProgress => ({
  periodStart: new Date(start),
  periodEnd: new Date(end),
  reachedBackTo: back === undefined ? null : new Date(back),
  finishedAt: finished ? new Date(LATER) : null,
  job: { startedAt: new Date(startedAt) },
});
const unfinished = (start: number, end: number, back?: number) =>
  row(start, end, { finished: false, back });

describe('coveredPeriods', () => {
  it.each<[string, StoredProgress[], [number, number][]]>([
    ['no row', [], []],
    ['a finished row, whole', [row(100, 200)], [[100, 200]]],
    [
      'a finished row whole, however far back its rows went',
      [row(100, 200, { back: 150 })],
      [[100, 200]],
    ],
    ['a finished row of one moment', [row(100, 100)], [[100, 100]]],
    [
      'an unfinished row, only later than the time it got back to',
      [unfinished(100, 200, 150)],
      [[151, 200]],
    ],
    ['an unfinished row that claims nothing', [unfinished(100, 200)], []],
    [
      'an unfinished row that got back only to its own end',
      [unfinished(100, 200, 200)],
      [],
    ],
    [
      'an unfinished row that got back to the epoch',
      [unfinished(0, 200, 0)],
      [[1, 200]],
    ],
    [
      'rows that overlap, as one period',
      [row(150, 300), row(100, 200)],
      [[100, 300]],
    ],
    [
      'a row within another one',
      [row(100, 400), row(200, 300), row(350, 380)],
      [[100, 400]],
    ],
    ['the same row twice', [row(100, 200), row(100, 200)], [[100, 200]]],
    ['rows that share a moment', [row(100, 200), row(200, 300)], [[100, 300]]],
    ['rows that touch', [row(201, 300), row(100, 200)], [[100, 300]]],
    [
      'rows with one millisecond between them, apart',
      [row(202, 300), row(100, 200)],
      [
        [100, 200],
        [202, 300],
      ],
    ],
    [
      'an unfinished row and the one that went on where it stopped',
      [unfinished(0, 300, 150), row(0, 150)],
      [[0, 300]],
    ],
    [
      'finished and unfinished rows in any order',
      [unfinished(500, 900, 700), row(0, 100), unfinished(50, 300, 200)],
      [
        [0, 100],
        [201, 300],
        [701, 900],
      ],
    ],
  ])('should give %s', (_name, rows, expected) => {
    expect(coveredPeriods(rows)).toEqual(
      expected.map(([start, end]) => ({ start, end })),
    );
    expect(coveredPeriods([...rows].reverse())).toEqual(coveredPeriods(rows));
  });

  describe('near the start of the sync that read it', () => {
    const startedAt = 10 * SYNC_OVERLAP_MS;
    const limit = startedAt - SYNC_OVERLAP_MS;

    it.each([
      ['at the start of the sync', startedAt],
      ['in the future', startedAt * 100],
      ['just after the limit', limit + 1],
    ])('should cut off a period whose end is %s', (_name, end) => {
      expect(coveredPeriods([row(0, end, { startedAt })])).toEqual([
        { start: 0, end: limit },
      ]);
      expect(
        coveredPeriods([
          row(0, end, { startedAt, finished: false, back: 1000 }),
        ]),
      ).toEqual([{ start: 1001, end: limit }]);
    });

    it('should cover an older period to its very end', () => {
      expect(coveredPeriods([row(0, limit, { startedAt })])).toEqual([
        { start: 0, end: limit },
      ]);
    });

    it('should give nothing for a period that lies wholly after the limit', () => {
      expect(
        coveredPeriods([
          row(limit + 1, startedAt, { startedAt }),
          row(startedAt * 2, startedAt * 3, { startedAt }),
        ]),
      ).toEqual([]);
    });

    it('should measure each row from its own sync', () => {
      const next = startedAt * 2;
      expect(
        coveredPeriods([
          row(0, startedAt, { startedAt }),
          row(limit + 1, next, { startedAt: next }),
        ]),
      ).toEqual([{ start: 0, end: next - SYNC_OVERLAP_MS }]);
    });
  });
});

describe('uncoveredPeriods', () => {
  it.each<[string, [number, number][], [number, number][]]>([
    ['everything if nothing is covered', [], [[0, 1000]]],
    ['nothing if all is covered', [[0, 1000]], []],
    ['nothing if more is covered', [[0, 2000]], []],
    ['what lies before a period', [[400, 1000]], [[0, 399]]],
    ['what lies after a period', [[0, 400]], [[401, 1000]]],
    [
      'the gaps, the newest first',
      [
        [100, 200],
        [300, 400],
      ],
      [
        [401, 1000],
        [201, 299],
        [0, 99],
      ],
    ],
    [
      'gaps of one millisecond',
      [
        [1, 499],
        [501, 999],
      ],
      [
        [1000, 1000],
        [500, 500],
        [0, 0],
      ],
    ],
    ['nothing after the end', [[2000, 3000]], [[0, 1000]]],
  ])('should give %s', (_name, covered, expected) => {
    const toPeriods = (list: [number, number][]) =>
      list.map(([start, end]) => ({ start, end }));
    expect(uncoveredPeriods(toPeriods(covered), 1000)).toEqual(
      toPeriods(expected),
    );
  });
});

describe('requestedPeriods', () => {
  const now = new Date('2024-03-01T12:00:00.250Z');
  const range = (start: string, end: string) =>
    requestedPeriods(SyncMode.RANGE, now, new Date(start), new Date(end));

  it('should give everything until now for ALL, whatever the dates', () => {
    const all = [{ start: 0, end: now.getTime() }];
    expect(requestedPeriods(SyncMode.ALL, now)).toEqual(all);
    expect(requestedPeriods(SyncMode.ALL, now, now, new Date(0))).toEqual(all);
  });

  it('should leave the periods of RECENT to what is covered', () => {
    expect(requestedPeriods(SyncMode.RECENT, now)).toBeUndefined();
  });

  it('should take the dates of a RANGE as they are, to the millisecond', () => {
    expect(
      range('2024-01-15T00:00:00.400Z', '2024-01-20T00:00:00.401Z'),
    ).toEqual([
      {
        start: Date.parse('2024-01-15T00:00:00.400Z'),
        end: Date.parse('2024-01-20T00:00:00.401Z'),
      },
    ]);
  });

  it('should hold a RANGE between the epoch and now', () => {
    expect(range('0001-01-01T00:00:00Z', '2030-01-01T00:00:00Z')).toEqual([
      { start: 0, end: now.getTime() },
    ]);
  });

  it.each([
    ['in the future', '2024-03-01T12:00:00.251Z', '2030-01-01T00:00:00Z'],
    ['before the epoch', '1960-01-01T00:00:00Z', '1965-01-01T00:00:00Z'],
  ])('should give no period for a RANGE wholly %s', (_name, start, end) => {
    expect(range(start, end)).toEqual([]);
  });

  it('should refuse an unknown mode', () => {
    expect(() => requestedPeriods('SOMETIMES' as SyncMode, now)).toThrow(
      BadRequestException,
    );
  });
});
