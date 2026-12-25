import { BadRequestException } from '@nestjs/common';
import { SyncProgress } from '@/generated/prisma/client';
import { Period, SyncMode } from '@lib/exchange/exchange.base';

/**
 * An exchange can show a row some time after the time that the row has, and its clock can differ
 * from ours. So the last minutes before a sync do not count as covered by it: the next RECENT
 * reads them again.
 */
export const SYNC_OVERLAP_MS = 5 * 60 * 1000;

/** A progress row, with the start of its job */
export type StoredProgress = Pick<
  SyncProgress,
  'periodStart' | 'periodEnd' | 'reachedBackTo' | 'finishedAt'
> & { job: { startedAt: Date } };

/**
 * Work out the time that these progress rows, of one key and one part, cover: what a later sync
 * need not read.
 *
 * - A finished row covers its whole period. An unfinished one covers what is later than the time
 *   it got back to; more rows of that very time may be on the page that was not read.
 * - Nothing counts from `SYNC_OVERLAP_MS` before the start of the row's job on. This is measured
 *   from the job and not from the end of the period, so an old period is covered to its end.
 *
 * @returns Periods that neither overlap nor touch, the oldest first
 */
export function coveredPeriods(rows: StoredProgress[]): Period[] {
  const claims = rows
    .flatMap(({ periodStart, periodEnd, reachedBackTo, finishedAt, job }) => {
      if (!finishedAt && !reachedBackTo) {
        return [];
      }
      const start = finishedAt
        ? periodStart.getTime()
        : reachedBackTo.getTime() + 1;
      const end = Math.min(
        periodEnd.getTime(),
        job.startedAt.getTime() - SYNC_OVERLAP_MS,
      );
      return start <= end ? [{ start, end }] : [];
    })
    .sort((a, b) => a.start - b.start);

  const covered: Period[] = [];
  for (const claim of claims) {
    const last = covered.at(-1);
    // Times are whole milliseconds, so two periods touch if the next one starts 1 ms later
    if (last && claim.start <= last.end + 1) {
      last.end = Math.max(last.end, claim.end);
    } else {
      covered.push(claim);
    }
  }
  return covered;
}

/**
 * Give what is not covered, from the Unix epoch to a time.
 *
 * @param covered As `coveredPeriods` gives it
 * @param end In milliseconds, included
 * @returns The newest period first, so that a sync that stops has read the newest rows
 */
export function uncoveredPeriods(covered: Period[], end: number): Period[] {
  const gaps: Period[] = [];
  let start = 0;
  for (const period of covered) {
    if (start < period.start) {
      gaps.push({ start, end: Math.min(period.start - 1, end) });
    }
    start = Math.max(start, period.end + 1);
  }
  if (start <= end) {
    gaps.push({ start, end });
  }
  return gaps.filter((gap) => gap.start <= gap.end).reverse();
}

/**
 * Give the periods that a sync mode asks for, held between the Unix epoch and the end time of the
 * sync. ALL and RECENT ignore the dates of the user.
 *
 * @param syncEnd The one end time of the whole sync
 * @param startDate Required only in case of SyncMode.RANGE
 * @param endDate Required only in case of SyncMode.RANGE
 * @returns No period for a RANGE that lies in the future. `undefined` for RECENT: its periods are
 * those that are not covered yet, which differ from part to part
 */
export function requestedPeriods(
  syncMode: SyncMode,
  syncEnd: Date,
  startDate?: Date,
  endDate?: Date,
): Period[] | undefined {
  switch (syncMode) {
    case SyncMode.ALL:
      // On every run, whatever is covered already, so this repairs any gap. The rows already
      // stored are skipped. Limits: it brings back the synced orders that the user has deleted,
      // and it can take long on a large account
      return [{ start: 0, end: syncEnd.getTime() }];
    case SyncMode.RECENT:
      return undefined;
    case SyncMode.RANGE: {
      // The dates are taken as given: an end in the future and a start equal to the end are fine.
      // A start date without a time means midnight UTC at the start of that day; an end date
      // without one is made the end of that day by the controller (see `toSyncEndDate`).
      const start = new Date(startDate).getTime();
      const end = new Date(endDate).getTime();
      const validationErrors = [];
      if (isNaN(start)) {
        validationErrors.push({
          field: 'startDate',
          error: 'Select the `Start date` of the synchronization window',
        });
      }
      if (isNaN(end)) {
        validationErrors.push({
          field: 'endDate',
          error: 'Select the `End date` of the synchronization window',
        });
      }
      if (start > end) {
        validationErrors.push({
          field: 'startDate',
          error: 'Select a `Start date` smaller than the `End date`',
        });
      }
      if (validationErrors.length) {
        throw new BadRequestException(validationErrors);
      }

      const period = {
        start: Math.max(0, start),
        end: Math.min(end, syncEnd.getTime()),
      };
      return period.start <= period.end ? [period] : [];
    }
    default:
      throw new BadRequestException({
        field: 'syncMode',
        error: '`Sync mode` has to be one of (`ALL`, `RECENT` or `RANGE`)',
      });
  }
}
