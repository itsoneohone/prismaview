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

const transferIdsOf = (rows: LedgerEntry[]) =>
  rows.flatMap(({ builtTransferId }) =>
    builtTransferId === null ? [] : [builtTransferId],
  );

/** Builds rows inside one transaction, in which the user is locked (see `lockUser`) */
class BatchBuilder {
  readonly builtIds = new Set<number>();

  /** @param transferIds The transfers that exist already: Kraken's id of the row => our id */
  constructor(
    private tx: Prisma.TransactionClient,
    private owner: Owner,
    private transferIds: Map<string, number>,
  ) {}

  /**
   * Make each of these rows a transfer of its own. One that has a transfer keeps it, and only its kind
   * is corrected. One whose coin does not fit stays unbuilt.
   */
  async toTransfers(rows: LedgerEntry[], kind: TransferKindEnum) {
    const storedIds = transferIdsOf(rows);
    if (storedIds.length > 0) {
      await this.tx.transfer.updateMany({
        where: { id: { in: storedIds }, kind: { not: kind } },
        data: { kind },
      });
    }
    for (const row of rows.filter(({ isBuilt }) => !isBuilt)) {
      const { ledgerId: transferId, currency, exchangeCurrency } = row;
      if (isCoinTooLong(currency) || isCoinTooLong(exchangeCurrency)) {
        logger.warn(
          `Ledger row "#${row.id}" stays unbuilt: the name of its coin is too long`,
        );
        continue;
      }
      let id = this.transferIds.get(transferId);
      if (id === undefined) {
        const { datetime, amount, fee, accessKeyId } = row;
        ({ id } = await this.tx.transfer.create({
          data: {
            ...this.owner,
            transferId,
            kind,
            datetime,
            currency,
            exchangeCurrency,
            amount,
            fee,
            accessKeyId,
            // Without any wallet address, as the ledger row is stored without one
            rawData: row.rawData as Prisma.InputJsonValue,
          },
          select: { id: true },
        }));
      }
      await this.markBuilt([row], { builtTransferId: id });
    }
  }

  /**
   * Build what is left of the rows of one event.
   *
   * @param rows All of them, built or not
   * @param trade The stored trade with the id of the event, if there is one
   */
  async buildEvent(rows: LedgerEntry[], trade: Trade | undefined) {
    const left = rows.filter(({ isBuilt }) => !isBuilt);
    if (left.length === rows.length && !isComplete(rows)) {
      // The other rows can come with a later sync
      return;
    }
    const inTransfers = rows.filter(
      ({ builtTransferId }) => builtTransferId !== null,
    );
    if (trade) {
      const linked = rows.filter(
        ({ builtTradeId }) => builtTradeId === trade.id,
      );
      return this.addToTrade(trade, linked, inTransfers, left);
    }
    if (inTransfers.length + left.length === rows.length) {
      // Also if some are transfers: those can have been built before the others came
      return this.buildWholeEvent(rows);
    }
    // Something that the other rows were built into was deleted, so it must not come back, and
    // without those rows the amounts of a trade would be wrong
    return inTransfers.length > 0
      ? this.toTransfers(left, moveKind(rows) ?? TransferKindEnum.OTHER)
      : this.markBuilt(left, {});
  }

  /** @param rows All rows of the event, each of them left or a transfer */
  private async buildWholeEvent(rows: LedgerEntry[]) {
    const kind = moveKind(rows);
    if (kind) {
      return this.toTransfers(rows, kind);
    }
    const values = toLedgerTrade(rows);
    if (!values) {
      return this.toOthers(rows);
    }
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
    this.warnIfUnclear(rows);
    return this.moveToTrade(rows, id);
  }

  /**
   * Correct a stored trade by all the rows of its event, and link those that are not linked yet. A row
   * that did not fit the trade when it came is a transfer. It can fit now, with the rows that are left.
   */
  private async addToTrade(
    trade: Trade,
    linked: LedgerEntry[],
    inTransfers: LedgerEntry[],
    left: LedgerEntry[],
  ) {
    const rows = [...linked, ...inTransfers, ...left];
    let data: Prisma.TradeUncheckedUpdateInput;
    if (trade.source === TradeSourceEnum.LEDGER) {
      data = toLedgerTrade(rows);
      if (!data) {
        return this.toOthers(left);
      }
    } else {
      const { fee, feeCurrency } = eventFee(rows);
      // From the exchange's answer, as an earlier build can have changed the stored fee
      data =
        fee === null
          ? readTradeFee(trade.rawData, trade.quote)
          : { fee, feeCurrency };
    }
    await this.tx.trade.update({ where: { id: trade.id }, data });
    this.warnIfUnclear(rows);
    return this.moveToTrade([...inTransfers, ...left], trade.id);
  }

  /** Link these rows to a trade, in place of the transfers that some of them are */
  private async moveToTrade(rows: LedgerEntry[], builtTradeId: number) {
    await this.markBuilt(rows, { builtTradeId, builtTransferId: null });
    const ids = transferIdsOf(rows);
    if (ids.length > 0) {
      await this.tx.transfer.deleteMany({ where: { id: { in: ids } } });
    }
  }

  private toOthers(rows: LedgerEntry[]) {
    logger.warn(
      `Ledger rows ${namesOf(rows)} cannot be stored as a trade, so each is a transfer`,
    );
    return this.toTransfers(rows, TransferKindEnum.OTHER);
  }

  private warnIfUnclear(rows: LedgerEntry[]) {
    if (eventFee(rows).isUnclear) {
      logger.warn(
        `The fee of ledger rows ${namesOf(rows)} is not used: it is in more than one coin, or does not fit`,
      );
    }
  }

  private async markBuilt(
    rows: LedgerEntry[],
    link: { builtTradeId?: number; builtTransferId?: number | null },
  ) {
    const ids = rows.map(({ id }) => id);
    await this.tx.ledgerEntry.updateMany({
      where: { id: { in: ids } },
      data: { isBuilt: true, ...link },
    });
    ids.forEach((id) => this.builtIds.add(id));
  }
}

/** Build the next rows after `lastId`. The user must be locked */
async function buildBatch(
  tx: Prisma.TransactionClient,
  owner: Owner,
  lastId: number,
) {
  const batch = await tx.ledgerEntry.findMany({
    where: { ...owner, isBuilt: false, id: { gt: lastId } },
    orderBy: { id: 'asc' },
    take: ROWS_PER_BATCH,
  });
  const refids = [
    ...new Set(batch.filter(isGrouped).map(({ refid }) => refid)),
  ];
  const ofEvent = { ...owner, refid: { in: refids } };
  const grouped = refids.length
    ? await tx.ledgerEntry.findMany({ where: ofEvent, orderBy: { id: 'asc' } })
    : [];
  // If the first of its rows that are left lies in an earlier batch, an event was looked at there
  const events = refids
    .map((id) => grouped.filter((row) => row.refid === id && isGrouped(row)))
    .filter((rows) => rows.find(({ isBuilt }) => !isBuilt).id > lastId);

  const trades = refids.length
    ? await tx.trade.findMany({ where: { ...owner, tradeId: { in: refids } } })
    : [];
  const ledgerIds = [...batch, ...grouped]
    .filter(({ isBuilt }) => !isBuilt)
    .map(({ ledgerId }) => ledgerId);
  const transfers = ledgerIds.length
    ? await tx.transfer.findMany({
        select: { id: true, transferId: true },
        where: { ...owner, transferId: { in: ledgerIds } },
      })
    : [];

  const builder = new BatchBuilder(
    tx,
    owner,
    new Map(transfers.map(({ transferId, id }) => [transferId, id])),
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
  return {
    // Rows that wait are passed too, so that each is looked at once in a sync
    lastId: batch.length === ROWS_PER_BATCH ? batch.at(-1).id : undefined,
    builtCount: builder.builtIds.size,
    leftCount: batch.filter(({ id }) => !builder.builtIds.has(id)).length,
  };
}

/**
 * Build trades and transfers from the ledger rows of the user that are not built yet, whichever key
 * read them, and also those that an earlier sync left. The rules are in
 * `kraken-ledger-rule.ts` and `ledger-event.ts`.
 *
 * Each batch is one transaction, and only while the job is RUNNING. So a build that stops goes on at
 * the next sync, and building again changes nothing. Only a late row of an event makes the transfers of
 * its other rows be judged again, together with it. A batch is not a page, and does not count as one.
 */
export async function buildFromLedger(
  prisma: PrismaService,
  jobId: number,
  { userId, exchange }: Owner,
): Promise<void> {
  let lastId = 0;
  let builtCount = 0;
  let leftCount = 0;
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
    lastId = batch.lastId;
    builtCount += batch.builtCount;
    leftCount += batch.leftCount;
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
  if (rows.length === 0) {
    return;
  }
  await tx.ledgerEntry.updateMany({
    where: { id: { in: rows.map(({ id }) => id) } },
    data: { isBuilt: false, builtTransferId: null },
  });
  await tx.transfer.deleteMany({ where: { id: { in: transferIdsOf(rows) } } });
}
