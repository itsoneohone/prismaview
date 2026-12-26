import { TransferKindEnum } from '@/generated/prisma/client';

/**
 * What a row of Kraken's ledger is built into. The rows of an event under `TRADE` or `DELISTING` are
 * looked at together. Under any other rule a row is a transfer of that kind, on its own.
 */
export type LedgerRule = 'TRADE' | 'DELISTING' | TransferKindEnum;

const RULES_BY_TYPE = new Map<string | null, LedgerRule>([
  ['trade', 'TRADE'],
  ['spend', 'TRADE'],
  ['receive', 'TRADE'],
  ['adjustment', 'TRADE'],
  ['conversion', 'TRADE'],
  ['deposit', TransferKindEnum.DEPOSIT],
  ['withdrawal', TransferKindEnum.WITHDRAWAL],
  ['staking', TransferKindEnum.REWARD],
  ['reward', TransferKindEnum.REWARD],
  ['dividend', TransferKindEnum.REWARD],
  ['credit', TransferKindEnum.REWARD],
  // Costs and results of a margin position. No trade is made of them
  ['margin', TransferKindEnum.OTHER],
  ['rollover', TransferKindEnum.OTHER],
  ['settled', TransferKindEnum.OTHER],
]);

// Of the type `transfer`
const RULES_BY_TRANSFER_SUBTYPE = new Map<string | null, LedgerRule>([
  ['spottostaking', TransferKindEnum.INTERNAL],
  ['stakingfromspot', TransferKindEnum.INTERNAL],
  ['stakingtospot', TransferKindEnum.INTERNAL],
  ['spotfromstaking', TransferKindEnum.INTERNAL],
  ['autoallocation', TransferKindEnum.INTERNAL],
  ['migration', TransferKindEnum.INTERNAL],
  ['delistingconversion', 'DELISTING'],
]);

/** Whether the rows of an event under this rule are looked at together */
export const isGroupRule = (rule: LedgerRule): boolean =>
  rule === 'TRADE' || rule === 'DELISTING';

/** Give the rule for a row of Kraken's ledger. A type or subtype that is not known is `OTHER` */
export function ledgerRuleOf({
  refid,
  type,
  subtype,
}: {
  refid: string | null;
  type: string | null;
  subtype: string | null;
}): LedgerRule {
  if (subtype === 'airdrop') {
    return TransferKindEnum.REWARD;
  }
  if (subtype === 'dustsweeping') {
    // Several coins for one: to share the received amount between them needs prices
    return TransferKindEnum.OTHER;
  }
  const rule =
    (type === 'transfer'
      ? RULES_BY_TRANSFER_SUBTYPE.get(subtype)
      : RULES_BY_TYPE.get(type)) ?? TransferKindEnum.OTHER;
  // Without a refid, nothing says which rows belong together
  return isGroupRule(rule) && refid === null ? TransferKindEnum.OTHER : rule;
}
