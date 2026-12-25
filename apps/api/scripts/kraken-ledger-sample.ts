/**
 * Utility, not part of the app: show what a key's Kraken ledger holds, so that the profit and loss
 * rules can be checked against real rows before they are built.
 *
 * Run from apps/api, with the API server stopped (it shares the key's counter and nonces):
 *
 *   pnpm run kraken:ledger-sample <accessKeyId> [pages]
 *   pnpm run kraken:ledger-sample <accessKeyId> --around <YYYY-MM-DD>
 *
 * With --around, it reads every row from the day before that date to the day after (UTC) and
 * prints them all, grouped by reference id: the way to see both halves of one event, such as a
 * move into staking.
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
import { InvalidNonce, kraken, NetworkError } from 'ccxt';
import { krakenClientFor } from './shared/kraken-client';

const DEFAULT_PAGES = 20;
const DAY_SECONDS = 24 * 60 * 60;
/** --around reads at most this many pages (2,000 rows) */
const AROUND_MAX_PAGES = 40;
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

const countText = (count: number) =>
  Number.isNaN(count) ? '(not given)' : String(count);

/** Stops the whole run: more calls would only prolong the key's trouble */
class StopError extends Error {}

/**
 * Kraken's temporary lockout (after bad nonces or failed sign-ins) comes as the same ccxt class as
 * its rate limit, so the message tells them apart. The message is read here, never printed
 */
const isLockout = (error: unknown) =>
  error instanceof Error && error.message.includes('Temporary lockout');

/** What came back instead of a JSON answer: its kind only, never its content */
const describe = (response: unknown) =>
  typeof response === 'string'
    ? `text starting with "${response.trim().slice(0, 1)}" (${response.length} characters)`
    : typeof response;

/**
 * One page of the ledger. Waits and tries again on a network-kind failure (rate limit, busy,
 * timeout) or an answer that is not JSON (ccxt passes that through without an error). A lockout
 * or a bad nonce stops the run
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
      // Only the class: the message can carry what was sent, so no cause either
      const name = (error as Error).constructor.name;
      if (isLockout(error) || error instanceof InvalidNonce) {
        throw new StopError(
          `Kraken refused the key (${isLockout(error) ? 'temporary lockout' : name}); stopped`,
        );
      }
      // Rate limit, busy, unavailable, timeout: worth another try
      if (!(error instanceof NetworkError) || attempt >= MAX_TRIES) {
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`A call failed: ${name}`);
      }
      console.log(`\n${name}, waiting ${RETRY_SECONDS} s...`);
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
        count: result.count === undefined ? NaN : Number(result.count),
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

/** Every row from the day before `dateText` to the day after, grouped by reference id */
async function around(exchange: kraken, dateText: string | undefined) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(dateText ?? '')
    ? Date.parse(`${dateText}T00:00:00Z`) / 1000
    : NaN;
  if (Number.isNaN(day)) {
    throw new Error('Give the date after --around as YYYY-MM-DD');
  }
  // Kraken's start and end leave out the exact second given
  const start = day - DAY_SECONDS - 1;
  const end = day + 2 * DAY_SECONDS;

  const rows: LedgerRow[] = [];
  let full = false;
  for (let page = 0; page < AROUND_MAX_PAGES; page += 1) {
    const { rows: pageRows } = await fetchPage(exchange, {
      start,
      end,
      ofs: page * 50,
    });
    rows.push(...pageRows);
    process.stdout.write(`\rRows read: ${rows.length}`);
    if (pageRows.length < 50) break;
    full = page === AROUND_MAX_PAGES - 1;
  }
  const from = new Date((day - DAY_SECONDS) * 1000).toISOString().slice(0, 10);
  const to = new Date((day + DAY_SECONDS) * 1000).toISOString().slice(0, 10);
  console.log(
    `\n\nEvery row from ${from} to ${to} (UTC), grouped by reference id:`,
  );
  if (full) {
    console.log(
      `  (stopped at ${AROUND_MAX_PAGES} pages: the window holds more rows)`,
    );
  }
  if (rows.length === 0) {
    console.log('  none');
    return;
  }

  const byRef = new Map<string, LedgerRow[]>();
  for (const row of [...rows].sort((a, b) => a.time - b.time)) {
    byRef.set(row.refid, [...(byRef.get(row.refid) ?? []), row]);
  }
  for (const [refid, group] of byRef) {
    console.log(
      `  ref ${refid} (${group.length} ${group.length === 1 ? 'row' : 'rows'})`,
    );
    for (const row of group) console.log(`    ${show(row)}`);
  }
}

async function main() {
  const exchange = await krakenClientFor(Number(process.argv[2]));
  if (process.argv[3] === '--around') {
    await around(exchange, process.argv[4]);
    return;
  }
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
  console.log(`\nKraken says the ledger holds ${countText(total)} rows.\n`);

  console.log(
    'One page per type, and one of KFEE (rows on the page, how many match, Kraken count):',
  );
  const filters = [
    ...TYPES.map((type) => ({
      label: type,
      params: { type },
      matches: (row: LedgerRow) => row.type === type,
    })),
    {
      label: 'asset KFEE',
      params: { asset: 'KFEE' },
      matches: (row: LedgerRow) => row.asset === 'KFEE',
    },
  ];
  for (const { label, params, matches } of filters) {
    try {
      const { rows, count } = await fetchPage(exchange, params);
      keep(rows);
      console.log(
        `  ${label.padEnd(12)} ${rows.length} rows, ${rows.filter(matches).length} match; Kraken counts ${countText(count)}`,
      );
    } catch (error) {
      // A lockout or a bad nonce stops the run; any other failure is this filter's only
      if (error instanceof StopError) throw error;
      console.log(`  ${label.padEnd(12)} ${(error as Error).message}`);
    }
  }

  const rows = [...byId.values()].sort((a, b) => b.time - a.time);
  if (rows.length === 0) {
    console.log('\nThe ledger is empty.');
    return;
  }

  console.log(`\nRows by type/subtype (${rows.length} rows read):`);
  console.log(
    '  (the sample, not the whole ledger; the Kraken counts above are the totals)',
  );
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(kindOf(row), (counts.get(kindOf(row)) ?? 0) + 1);
  for (const [kind, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${kind.padEnd(28)} ${count}`);
  }

  console.log('\nOther types sharing a reference id (how many of its rows):');
  console.log(
    '  (within the sample only: a partner outside it shows as none, as is likely for older rows)',
  );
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
