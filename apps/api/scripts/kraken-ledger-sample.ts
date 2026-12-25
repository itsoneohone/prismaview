/**
 * Utility, not part of the app: show what a key's Kraken ledger holds, so that the profit and loss
 * rules can be checked against real rows before they are built.
 *
 * Run from apps/api, with the API server stopped (it shares the key's counter and nonces):
 *
 *   pnpm run kraken:ledger-sample <accessKeyId>
 *
 * The key needs "Query ledger entries". The script reads the whole ledger, page by page (50 rows
 * a page), and prints:
 * 1. how many rows there are of each type and subtype;
 * 2. for each type and subtype, which other types share its reference ids (a trade's two sides,
 *    or a staking move and a deposit, share one);
 * 3. the newest two rows of each type and subtype, and of each fee-credit asset (KFEE).
 *
 * Every call only reads. Nothing is written anywhere. The key and the secret are never printed.
 * The rows printed hold amounts and balances: look them over before sharing the output.
 */
import { isRateLimitError } from '@lib/exchange/shared/kraken-pacer';
import { krakenClientFor } from './shared/kraken-client';

const EXAMPLES = 2;
const RETRY_SECONDS = 20;

interface LedgerRow {
  id: string;
  refid: string;
  time: number;
  type: string;
  subtype: string;
  aclass: string;
  asset: string;
  amount: string;
  fee: string;
  balance: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const kindOf = (row: LedgerRow) =>
  row.subtype ? `${row.type}/${row.subtype}` : row.type;

const show = (row: LedgerRow) =>
  [
    new Date(row.time * 1000).toISOString(),
    kindOf(row),
    row.asset,
    `amount ${row.amount}`,
    `fee ${row.fee}`,
    `balance ${row.balance}`,
    `ref ${row.refid}`,
  ].join('  ');

/** Up to `count` rows per group, in the order given (newest first) */
function examples(rows: LedgerRow[], groupOf: (row: LedgerRow) => string) {
  const groups = new Map<string, LedgerRow[]>();
  for (const row of rows) {
    const group = groups.get(groupOf(row)) ?? [];
    if (group.length < EXAMPLES) group.push(row);
    groups.set(groupOf(row), group);
  }
  return groups;
}

async function main() {
  const exchange = await krakenClientFor(Number(process.argv[2]));

  const rows: LedgerRow[] = [];
  let total = Infinity;
  while (rows.length < total) {
    let response: {
      result: { ledger: Record<string, Omit<LedgerRow, 'id'>>; count: number };
    };
    try {
      response = (await exchange.privatePostLedgers({
        ofs: rows.length,
      })) as typeof response;
    } catch (error) {
      if (isRateLimitError(error)) {
        console.log(`Rate limit reached, waiting ${RETRY_SECONDS} s...`);
        await sleep(RETRY_SECONDS * 1000);
        continue;
      }
      // Only the class: the message can carry what was sent, so no cause either
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`A call failed: ${(error as Error).constructor.name}`);
    }
    const page = Object.entries(response.result.ledger).map(([id, row]) => ({
      id,
      ...row,
    }));
    total = response.result.count;
    if (page.length === 0) break;
    rows.push(...page);
    process.stdout.write(`\rRead ${rows.length} of ${total} rows`);
  }
  console.log('\n');
  if (rows.length === 0) {
    console.log('The ledger is empty.');
    return;
  }
  rows.sort((a, b) => b.time - a.time);

  console.log('Rows by type/subtype:');
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(kindOf(row), (counts.get(kindOf(row)) ?? 0) + 1);
  for (const [kind, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${kind.padEnd(28)} ${count}`);
  }

  console.log('\nOther types sharing a reference id (how many of its rows):');
  const byRef = new Map<string, LedgerRow[]>();
  for (const row of rows)
    byRef.set(row.refid, [...(byRef.get(row.refid) ?? []), row]);
  for (const kind of counts.keys()) {
    const partners = new Map<string, number>();
    for (const row of rows.filter((r) => kindOf(r) === kind)) {
      const others = new Set(
        byRef
          .get(row.refid)!
          .filter((other) => other.id !== row.id)
          .map(kindOf),
      );
      for (const other of others.size ? others : ['(none)']) {
        partners.set(other, (partners.get(other) ?? 0) + 1);
      }
    }
    const list = [...partners].map(([other, n]) => `${other} ${n}`).join(', ');
    console.log(`  ${kind.padEnd(28)} ${list}`);
  }

  console.log('\nNewest rows of each type/subtype:');
  for (const [kind, group] of examples(rows, kindOf)) {
    console.log(`  ${kind}`);
    for (const row of group) console.log(`    ${show(row)}`);
  }

  const feeCredits = examples(
    rows.filter((row) => row.asset === 'KFEE'),
    () => 'KFEE',
  );
  console.log('\nNewest KFEE rows:');
  if (feeCredits.size === 0) console.log('  none');
  for (const row of feeCredits.get('KFEE') ?? []) console.log(`  ${show(row)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'The script failed');
  process.exit(1);
});
