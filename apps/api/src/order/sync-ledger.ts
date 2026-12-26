import { Logger } from '@nestjs/common';
import { AccessKey, Prisma } from '@/generated/prisma/client';
import { LedgerValue } from '@lib/exchange/exchange.base';
import { NotSavedRow, PageSaver, shownId } from '@order/sync-part';

/**
 * Make the function that saves one page of the ledger of a key. Each row is stored as it is, whatever
 * its type, and as not built yet (see `buildFromLedger`). A row that is stored already is skipped, whichever key of the user
 * read it, and one that could not be read is logged and listed in `notSaved`.
 */
export function ledgerSaver({
  id: accessKeyId,
  userId,
  exchange,
}: Pick<AccessKey, 'id' | 'userId' | 'exchange'>): PageSaver<LedgerValue> {
  const logger = new Logger('SyncLedger');

  return async (tx, rows) => {
    const notSaved: NotSavedRow[] = [];
    const data: Prisma.LedgerEntryCreateManyInput[] = [];

    for (const { id, value } of rows) {
      if ('unreadable' in value) {
        const ledgerId = shownId(id);
        const reason = value.unreadable;
        logger.warn(`Ledger row "${ledgerId}" is not saved: ${reason}`);
        notSaved.push({ ledgerId, reason });
      } else {
        data.push({ ...value, ledgerId: id, userId, exchange, accessKeyId });
      }
    }

    // `count` holds only those really inserted
    const { count } = await tx.ledgerEntry.createMany({
      data,
      skipDuplicates: true,
    });
    return {
      savedLedgerCount: count,
      skippedLedgerCount: data.length - count,
      notSaved,
    };
  };
}
