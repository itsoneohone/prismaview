import { Logger } from '@nestjs/common';
import {
  AccessKey,
  Prisma,
  SyncPartEnum,
  TradeSourceEnum,
} from '@/generated/prisma/client';
import { Period, SyncSession, TradeValue } from '@lib/exchange/exchange.base';
import { rebuildForTrades } from '@order/ledger-build';
import {
  lockUser,
  NotSavedRow,
  PageSaver,
  saveRows,
  shownId,
  whileRunning,
} from '@order/sync-part';
import { PrismaService } from '@prismaModule/prisma.service';

type SyncKey = Pick<AccessKey, 'id' | 'userId' | 'exchange'>;

// How many orders are looked at together for trades that they lack
const ORDERS_PER_BATCH = 50;

/**
 * Give those of these trades that are stored, whichever key of the user read them. One that is known
 * only from the ledger does not count: the exchange's list has more of it.
 */
async function storedTradeIds(
  tx: Prisma.TransactionClient,
  { userId, exchange }: SyncKey,
  ids: string[],
): Promise<Set<string>> {
  const stored = await tx.trade.findMany({
    select: { tradeId: true },
    where: {
      userId,
      exchange,
      tradeId: { in: ids },
      source: { not: TradeSourceEnum.LEDGER },
    },
  });
  return new Set(stored.map(({ tradeId }) => tradeId));
}

/**
 * Make the function that saves one page of trades of a key. One on margin is left out and counted, a
 * trade that is stored is skipped, and one that could not be read is logged and listed in `notSaved`.
 *
 * A trade that was built from the ledger first gets the values of the exchange's list, and counts as
 * saved. It keeps the fee of the ledger, which is the real one.
 */
export function tradeSaver(accessKey: SyncKey): PageSaver<TradeValue> {
  const logger = new Logger('SyncTrades');
  const { id: accessKeyId, userId, exchange } = accessKey;

  return async (tx, rows) => {
    await lockUser(tx, userId);
    const stored = await tx.trade.findMany({
      select: {
        id: true,
        tradeId: true,
        source: true,
        fee: true,
        feeCurrency: true,
      },
      where: { userId, exchange, tradeId: { in: rows.map(({ id }) => id) } },
    });
    const storedById = new Map(stored.map((trade) => [trade.tradeId, trade]));
    const notSaved: NotSavedRow[] = [];
    const data: Prisma.TradeCreateManyInput[] = [];
    let marginTradeCount = 0;
    const updatedIds: string[] = [];

    for (const { id: tradeId, value } of rows) {
      if ('isMargin' in value) {
        marginTradeCount += 1;
        continue;
      }
      const storedTrade = storedById.get(tradeId);
      if (storedTrade && storedTrade.source !== TradeSourceEnum.LEDGER) {
        continue;
      }
      if ('unreadable' in value) {
        const reason = value.unreadable;
        const shown = shownId(tradeId);
        logger.warn(`Trade "${shown}" is not saved: ${reason}`);
        notSaved.push({ tradeId: shown, reason });
      } else {
        const values = {
          ...value,
          accessKeyId,
          source: TradeSourceEnum.TRADES,
        };
        if (storedTrade) {
          const { id, fee, feeCurrency } = storedTrade;
          await tx.trade.update({
            where: { id },
            data: { ...values, ...(fee !== null && { fee, feeCurrency }) },
          });
          updatedIds.push(tradeId);
        } else {
          data.push({ ...values, tradeId, userId, exchange });
        }
      }
    }

    const { count } = await tx.trade.createMany({ data, skipDuplicates: true });
    const savedIds = [...updatedIds, ...data.map(({ tradeId }) => tradeId)];
    await rebuildForTrades(tx, accessKey, savedIds);
    const savedTradeCount = count + updatedIds.length;
    return {
      savedTradeCount,
      skippedTradeCount:
        rows.length - marginTradeCount - notSaved.length - savedTradeCount,
      marginTradeCount,
      notSaved,
    };
  };
}

/**
 * Fetch by id the trades that the orders of a sync still lack, once the trades of its periods are
 * read. Only an order that was opened before the period it closed in can lack one: a trade made
 * before the period. This is the same in every mode, but ALL reads from the start, so it finds no
 * such order, and after a RECENT all earlier trades are stored already.
 *
 * The orders are looked up in the database, by the key that stored them, so also those that an
 * earlier sync stored before it failed. Each batch is saved as a page is (see `saveRows`), but
 * without any progress: these trades say nothing about a period.
 *
 * @param orderPeriods The periods of which this sync has read the orders
 */
export async function syncMissingTrades(
  prisma: PrismaService,
  {
    jobId,
    accessKey,
    orderPeriods,
    tradeIdsOf,
    readTradesById,
    savePage,
  }: {
    jobId: number;
    accessKey: SyncKey;
    orderPeriods: Period[];
    savePage: PageSaver<TradeValue>;
  } & Pick<SyncSession, 'tradeIdsOf' | 'readTradesById'>,
): Promise<void> {
  const { id: accessKeyId, userId, exchange } = accessKey;

  /** The next orders after `lastId`, and the ids of the trades that they lack */
  const lookUp = (period: Period, lastId: number) =>
    // This also moves the job's `updatedAt`, as many batches may lack nothing
    whileRunning(prisma, jobId, { part: SyncPartEnum.TRADES }, async (tx) => {
      const orders = await tx.order.findMany({
        select: { id: true, rawData: true },
        where: {
          id: { gt: lastId },
          userId,
          exchange,
          accessKeyId,
          // From the exchange's answer, as the user can change the date of a stored order
          AND: [
            { rawData: { path: ['timestamp'], lt: period.start } },
            {
              // When it closed. ccxt can give this 1 ms too low
              rawData: {
                path: ['lastUpdateTimestamp'],
                gte: period.start - 1,
                lte: period.end,
              },
            },
          ],
        },
        orderBy: { id: 'asc' },
        take: ORDERS_PER_BATCH,
      });
      const ids = [
        ...new Set(orders.flatMap(({ rawData }) => tradeIdsOf(rawData))),
      ];
      const storedIds = await storedTradeIds(tx, accessKey, ids);
      return {
        lastId: orders.at(-1)?.id,
        missing: ids.filter((id) => !storedIds.has(id)),
      };
    });

  for (const period of orderPeriods) {
    let lastId = 0;
    while (lastId !== undefined) {
      const batch = await lookUp(period, lastId);
      for await (const rows of readTradesById(batch.missing)) {
        await saveRows(prisma, jobId, rows, savePage);
      }
      lastId = batch.lastId;
    }
  }
}
