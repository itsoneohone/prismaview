/**
 * Utility, not part of the app: show what a key's Kraken ledger holds, so that the profit and loss
 * rules can be checked against real rows before they are built.
 *
 * Run from apps/api, with the API server stopped (it shares the key's counter and nonces):
 *
 *   pnpm run kraken:ledger-sample <accessKeyId> [pages]
 *
 * The key needs "Query ledger entries". A ledger can hold hundreds of thousands of rows (staking
 * rewards add up), so the script reads a sample, 50 rows a page:
 * - the newest pages (20 unless `pages` is given);
 * - one page for each row type Kraken can filter on, so that rare types show up too;
 * - one page of KFEE rows (fee credits).
 *
 * It prints, for the rows read:
 * 1. how many rows there are of each type and subtype;
 * 2. for each type and subtype, which other types share its reference ids (a trade's two sides,
 *    or a staking move and a deposit, share one). A partner outside the sample shows as none;
 * 3. the newest two rows of each type and subtype, and of KFEE.
 *
 * Every call only reads. Nothing is written anywhere. The key and the secret are never printed.
 * The rows printed hold amounts and balances: look them over before sharing the output.
 */
import { kraken } from 'ccxt';
import { isRateLimitError } from '@lib/exchange/shared/kraken-pacer';
import { krakenClientFor } from './shared/kraken-client';

const DEFAULT_PAGES = 20;
const EXAMPLES = 2;
const RETRY_SECONDS = 20;
const MAX_TRIES = 4;
const PAUSE_MS = 1000;

/** The types of Kraken's Ledgers filter, plus the ones seen in ledgers. One page each */
const TYPES = [
  'trade',
  'deposit',
  'withdrawal',
  'transfer',
  'margin',
  'adjustment',
  'rollover',
  'credit',
  'settled',
  'staking',
  'dividend',
  'sale',
  'earn',
  'spend',
  'receive',
];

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

interface LedgerPage {
  rows: LedgerRow[];
  count: number;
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

/** What came back instead of a JSON answer: its kind only, never its content */
const describe = (response: unknown) =>
  typeof response === 'string'
    ? `text starting with "${response.trim().slice(0, 1)}" (${response.length} characters)`
    : typeof response;

/**
 * One page of the ledger. Waits and tries again when Kraken refuses for its rate limit, or when
 * the answer is not JSON (ccxt passes that through without an error)
 */
async function fetchPage(
  exchange: kraken,
  params: Record<string, string | number>,
): Promise<LedgerPage> {
  for (let attempt = 1; ; attempt += 1) {
    await sleep(PAUSE_MS);
    let response: unknown;
    try {
      response = await exchange.privatePostLedgers(params);
    } catch (error) {
      if (!isRateLimitError(error) || attempt >= MAX_TRIES) {
        // Only the class: the message can carry what was sent, so no cause either
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`A call failed: ${(error as Error).constructor.name}`);
      }
      console.log(`\nRate limit reached, waiting ${RETRY_SECONDS} s...`);
      await sleep(RETRY_SECONDS * 1000);
      continue;
    }
    const result = (response as { result?: unknown } | undefined)?.result as
      | { ledger?: Record<string, Omit<LedgerRow, 'id'>>; count?: number }
      | undefined;
    if (result?.ledger) {
      return {
        rows: Object.entries(result.ledger).map(([id, row]) => ({
          id,
          ...row,
        })),
        count: Number(result.count),
      };
    }
    if (attempt >= MAX_TRIES) {
      throw new Error(
        `Kraken answered without a ledger ${MAX_TRIES} times; last answer: ${describe(response)}`,
      );
    }
    console.log(
      `\nAn answer without a ledger (${describe(response)}), waiting ${RETRY_SECONDS} s...`,
    );
    await sleep(RETRY_SECONDS * 1000);
  }
}

/** Up to EXAMPLES rows per group, in the order given (newest first) */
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
  const pages = process.argv[3] ? Number(process.argv[3]) : DEFAULT_PAGES;
  if (!Number.isInteger(pages) || pages < 1) {
    throw new Error('The number of pages must be a whole number above 0');
  }

  const byId = new Map<string, LedgerRow>();
  const keep = (rows: LedgerRow[]) =>
    rows.forEach((row) => byId.set(row.id, row));

  let total = 0;
  for (let page = 0; page < pages; page += 1) {
    const { rows, count } = await fetchPage(exchange, { ofs: page * 50 });
    total = count;
    keep(rows);
    process.stdout.write(`\rNewest rows: read ${byId.size}`);
    if (rows.length < 50) break;
  }
  console.log(`\nKraken says the ledger holds ${total} rows.\n`);

  console.log(
    'One page per type (rows on the page, and how many have that type):',
  );
  for (const type of TYPES) {
    try {
      const { rows, count } = await fetchPage(exchange, { type });
      keep(rows);
      const matching = rows.filter((row) => row.type === type).length;
      console.log(
        `  ${type.padEnd(12)} ${rows.length} rows, ${matching} of type ${type}; Kraken counts ${count}`,
      );
    } catch (error) {
      console.log(`  ${type.padEnd(12)} ${(error as Error).message}`);
    }
  }
  const kfee = await fetchPage(exchange, { asset: 'KFEE' });
  keep(kfee.rows);
  console.log(
    `  KFEE         ${kfee.rows.length} rows; Kraken counts ${kfee.count}`,
  );

  const rows = [...byId.values()].sort((a, b) => b.time - a.time);
  if (rows.length === 0) {
    console.log('\nThe ledger is empty.');
    return;
  }

  console.log(`\nRows by type/subtype (${rows.length} rows read):`);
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

  console.log('\nNewest KFEE rows:');
  const kfeeRows = rows
    .filter((row) => row.asset === 'KFEE')
    .slice(0, EXAMPLES);
  if (kfeeRows.length === 0) console.log('  none');
  for (const row of kfeeRows) console.log(`  ${show(row)}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'The script failed');
  process.exit(1);
});
