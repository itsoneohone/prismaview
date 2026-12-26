import { Logger } from '@nestjs/common';
import {
  AccessKey,
  LedgerEntry,
  Prisma,
  SyncPartEnum,
  Trade,
  TradeSourceEnum,
  TransferKindEnum,
} from '@/generated/prisma/client';
import {
  isGroupRule,
  LedgerRule,
  ledgerRuleOf,
} from '@lib/exchange/shared/kraken-ledger-rule';
import { readTradeFee } from '@lib/exchange/shared/kraken-trade';
import {
  eventFee,
  isCoinTooLong,
  isComplete,
  moveKind,
  toLedgerTrade,
} from '@order/ledger-event';
import { lockUser, whileRunning } from '@order/sync-part';
import { PrismaService } from '@prismaModule/prisma.service';

type Owner = Pick<AccessKey, 'userId' | 'exchange'>;

// How many rows that are not built yet are looked at together
const ROWS_PER_BATCH = 50;

// The log names only our own ids: never a type, a coin or an amount
const logger = new Logger('LedgerBuild');
const namesOf = (rows: LedgerEntry[]) =>
  rows.map(({ id }) => `#${id}`).join(', ');

const isGrouped = (row: Pick<LedgerEntry, 'refid' | 'type' | 'subtype'>) =>
  isGroupRule(ledgerRuleOf(row));

/** Built into something that was deleted since, or for that reason into nothing */
const isDeleted = (row: LedgerEntry) =>
  row.isBuilt && row.builtTradeId === null && row.builtTransferId === null;

const isTooLong = ({ currency, exchangeCurrency }: LedgerEntry) =>
  isCoinTooLong(currency) || isCoinTooLong(exchangeCurrency);

/**
 * Take back what was built from these rows, so that they are as if never built. A trade from the
 * exchange's list is only unlinked from them.
 */
async function takeBack(tx: Prisma.TransactionClient, rows: LedgerEntry[]) {
  const built = rows.filter(({ isBuilt }) => isBuilt);
  if (built.length === 0) {
    return;
  }
  await tx.ledgerEntry.updateMany({
    where: { id: { in: built.map(({ id }) => id) } },
    data: { isBuilt: false, builtTradeId: null, builtTransferId: null },
  });
  await tx.transfer.deleteMany({
    where: { id: { in: built.flatMap((row) => row.builtTransferId ?? []) } },
  });
  await tx.trade.deleteMany({
    where: {
      id: { in: built.flatMap((row) => row.builtTradeId ?? []) },
      source: TradeSourceEnum.LEDGER,
    },
  });
}

/** Builds rows inside one transaction, in which the user is locked (see `lockUser`) */
class BatchBuilder {
  /** How many rows are built now that were not before */
  builtCount = 0;

  /** @param kinds The kinds of the stored transfers of the events: Kraken's id of the row => kind */
  constructor(
    private tx: Prisma.TransactionClient,
    private owner: Owner,
    private kinds: Map<string, TransferKindEnum>,
  ) {}

  /** Make each of these rows a transfer of its own. One whose coin does not fit stays unbuilt */
  async toTransfers(rows: LedgerEntry[], kind: TransferKindEnum) {
    for (const { id } of rows.filter(isTooLong)) {
      logger.warn(
        `Ledger row "#${id}" stays unbuilt: the name of its coin is too long`,
      );
    }
    const isSame = rows.every((row) =>
      isTooLong(row) ? !row.isBuilt : this.kinds.get(row.ledgerId) === kind,
    );
    if (isSame) {
      // Only rows that do not fit are left, and they change nothing
      return;
    }
    await takeBack(this.tx, rows);
    for (const row of rows.filter((row) => !isTooLong(row))) {
      const { id } = await this.tx.transfer.create({
        data: {
          ...this.owner,
          transferId: row.ledgerId,
          kind,
          datetime: row.datetime,
          currency: row.currency,
          exchangeCurrency: row.exchangeCurrency,
          amount: row.amount,
          fee: row.fee,
          accessKeyId: row.accessKeyId,
          // Without any wallet address, as the ledger row is stored without one
          rawData: row.rawData as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      await this.markBuilt([row], { builtTransferId: id });
    }
  }

  /**
   * Build an event that has a row which is not built yet. All its rows are judged together, whatever
   * was built from some of them before, so the order in which they came makes no difference.
   *
   * @param rows All of them, built or not
   * @param trade The stored trade with the id of the event, if there is one
   */
  async buildEvent(rows: LedgerEntry[], trade: Trade | undefined) {
    if (trade && trade.source !== TradeSourceEnum.LEDGER) {
      return this.toListedTrade(rows, trade);
    }
    // What the user deleted must not come back
    const deleted = rows.filter(isDeleted);
    const rest = rows.filter((row) => !isDeleted(row));
    if (!isComplete(rows)) {
      // The other rows can come with a later sync
      return takeBack(this.tx, rest);
    }
    if (
      !rest.some(({ isBuilt }) => isBuilt) &&
      isComplete(deleted) &&
      moveKind(deleted) !== TransferKindEnum.INTERNAL
    ) {
      // A whole trade was deleted, and these late rows belong to it
      return this.markBuilt(rest, {});
    }
    const kind = moveKind(rows);
    // Without the rows of a deleted transfer, the amounts of a trade would be wrong
    if (kind || deleted.length > 0) {
      return this.toTransfers(rest, kind ?? TransferKindEnum.OTHER);
    }
    const values = toLedgerTrade(rows);
    if (!values) {
      logger.warn(
        `Ledger rows ${namesOf(rows)} cannot be stored as a trade, so each is a transfer`,
      );
      return this.toTransfers(rows, TransferKindEnum.OTHER);
    }
    await takeBack(this.tx, rows);
    const [{ refid: tradeId, accessKeyId }] = rows;
    const { id } = await this.tx.trade.create({
      data: {
        ...values,
        ...this.owner,
        tradeId,
        accessKeyId,
        source: TradeSourceEnum.LEDGER,
      },
      select: { id: true },
    });
    return this.linkToTrade(rows, id);
  }

  /** Link the rows of an event to its trade from the exchange's list, and give it their fee */
  private async toListedTrade(rows: LedgerEntry[], trade: Trade) {
    const isWhole = isComplete(rows);
    if (!isWhole && !rows.some(({ isBuilt }) => isBuilt)) {
      return;
    }
    await takeBack(this.tx, rows);
    const { fee, feeCurrency } = eventFee(isWhole ? rows : []);
    await this.tx.trade.update({
      where: { id: trade.id },
      // From the exchange's answer, as an earlier build can have changed the stored fee
      data:
        fee === null
          ? readTradeFee(trade.rawData, trade.quote)
          : { fee, feeCurrency },
    });
    if (isWhole) {
      await this.linkToTrade(rows, trade.id);
    }
  }

  private async linkToTrade(rows: LedgerEntry[], builtTradeId: number) {
    if (eventFee(rows).isUnclear) {
      logger.warn(
        `The fee of ledger rows ${namesOf(rows)} is not used: it is in more than one coin, or does not fit`,
      );
    }
    await this.markBuilt(rows, { builtTradeId });
  }

  private async markBuilt(
    rows: LedgerEntry[],
    link: { builtTradeId?: number; builtTransferId?: number },
  ) {
    await this.tx.ledgerEntry.updateMany({
      where: { id: { in: rows.map(({ id }) => id) } },
      data: { isBuilt: true, ...link },
    });
    this.builtCount += rows.filter(({ isBuilt }) => !isBuilt).length;
  }
}

/** Build the next rows after `lastId`. The user must be locked */
async function buildBatch(
  tx: Prisma.TransactionClient,
  owner: Owner,
  lastId: number,
) {
  const unbuilt = { ...owner, isBuilt: false };
  const batch = await tx.ledgerEntry.findMany({
    where: { ...unbuilt, id: { gt: lastId } },
    orderBy: { id: 'asc' },
    take: ROWS_PER_BATCH,
  });
  const refids = [
    ...new Set(batch.filter(isGrouped).map(({ refid }) => refid)),
  ];
  // By Kraken's id, as our own says in which order they came
  const grouped = refids.length
    ? await tx.ledgerEntry.findMany({
        where: { ...owner, refid: { in: refids } },
        orderBy: { ledgerId: 'asc' },
      })
    : [];
  // If one of its rows that are left lies in an earlier batch, an event was looked at there
  const events = refids
    .map((id) => grouped.filter((row) => row.refid === id && isGrouped(row)))
    .filter((rows) => rows.every(({ isBuilt, id }) => isBuilt || id > lastId));

  const trades = refids.length
    ? await tx.trade.findMany({ where: { ...owner, tradeId: { in: refids } } })
    : [];
  const transferIds = grouped.flatMap((row) => row.builtTransferId ?? []);
  const transfers = transferIds.length
    ? await tx.transfer.findMany({
        select: { transferId: true, kind: true },
        where: { ...owner, id: { in: transferIds } },
      })
    : [];

  const builder = new BatchBuilder(
    tx,
    owner,
    new Map(transfers.map(({ transferId, kind }) => [transferId, kind])),
  );
  for (const row of batch.filter((row) => !isGrouped(row))) {
    await builder.toTransfers(
      [row],
      ledgerRuleOf(row) as Exclude<LedgerRule, 'TRADE' | 'DELISTING'>,
    );
  }
  for (const rows of events) {
    await builder.buildEvent(
      rows,
      trades.find(({ tradeId }) => tradeId === rows[0].refid),
    );
  }
  const { builtCount } = builder;
  return batch.length === ROWS_PER_BATCH
    ? // Rows that wait are passed too, so that each is looked at once in a sync
      { builtCount, lastId: batch.at(-1).id }
    : { builtCount, leftCount: await tx.ledgerEntry.count({ where: unbuilt }) };
}

/**
 * Build trades and transfers from the ledger rows of the user that are not built yet, whichever key
 * read them, and also those that an earlier sync left. The rules are in
 * `kraken-ledger-rule.ts` and `ledger-event.ts`.
 *
 * Each batch is one transaction, and only while the job is RUNNING. So a build that stops goes on at
 * the next sync, and building again changes nothing. What an event gives depends only on its rows that
 * are stored: if a late one comes, what was built from the others is taken back, and all are judged
 * together. A batch is not a page, and does not count as one.
 */
export async function buildFromLedger(
  prisma: PrismaService,
  jobId: number,
  { userId, exchange }: Owner,
): Promise<void> {
  let lastId = 0;
  let builtCount = 0;
  let leftCount: number;
  while (lastId !== undefined) {
    const batch = await whileRunning(
      prisma,
      jobId,
      { part: SyncPartEnum.LEDGER },
      async (tx) => {
        await lockUser(tx, userId);
        return buildBatch(tx, { userId, exchange }, lastId);
      },
    );
    ({ lastId, leftCount } = batch);
    builtCount += batch.builtCount;
  }
  logger.log(
    `Order sync job "#${jobId}": ${builtCount} ledger rows built, ${leftCount} left for later`,
  );
}

/**
 * Leave the ledger rows of these events to the next build again, if they are linked to no trade. Call
 * it when the exchange's list has given the trades of these events: the rows belong to those now.
 * They can have been built into transfers, which would then count the event twice, or into a trade
 * that was deleted. The user must be locked.
 */
export async function rebuildForTrades(
  tx: Prisma.TransactionClient,
  { userId, exchange }: Owner,
  tradeIds: string[],
): Promise<void> {
  const rows = (
    await tx.ledgerEntry.findMany({
      where: {
        userId,
        exchange,
        refid: { in: tradeIds },
        isBuilt: true,
        builtTradeId: null,
      },
    })
  ).filter(isGrouped);
  await takeBack(tx, rows);
}
