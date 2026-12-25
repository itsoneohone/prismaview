/**
 * Utility, not part of the app: show the permission list Kraken gives for a stored key
 * (GetApiKeyInfo), to check it before the app's key check is built on it.
 *
 * Run from apps/api, with the API server stopped (it shares the key's nonces):
 *
 *   pnpm run kraken:key-info <accessKeyId>
 *
 * It prints only:
 * - the names of the fields in the answer (names, never values);
 * - the permission names, and whether each is on when Kraken gives on/off values;
 * - the key's query window (query_from, query_to) and expiry (valid_until).
 *
 * The answer also holds the key itself, its name, the account's IBAN and the IP allow-list: none
 * of those is printed. One call, which only reads. Nothing is written anywhere.
 */
import { krakenClientFor } from './shared/kraken-client';

/** Fields printed with their values; every other field is shown by name only */
const SHOWN = ['query_from', 'query_to', 'valid_until'];

/**
 * A field or permission name as documented: short and lower case. Anything else is counted, not
 * printed, in case an odd answer were keyed by a value such as the key itself
 */
const isPlainName = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-z_-]{1,40}$/.test(name);

const oddLine = (count: number) => (count ? [`(${count} odd names)`] : []);

/** A query-window or expiry value: a short number or date, else only its kind and length */
const showValue = (value: unknown) =>
  (typeof value === 'string' && value.length <= 30) ||
  typeof value === 'number' ||
  typeof value === 'boolean' ||
  value === null
    ? JSON.stringify(value)
    : typeof value === 'string'
      ? `(text, ${value.length} characters)`
      : `(${typeof value})`;

function printPermissions(permissions: unknown) {
  if (Array.isArray(permissions)) {
    console.log(`Permissions (a list of ${permissions.length}):`);
    for (const name of permissions.filter(isPlainName))
      console.log(`  ${name}`);
    for (const line of oddLine(
      permissions.filter((n) => !isPlainName(n)).length,
    )) {
      console.log(`  ${line}`);
    }
  } else if (permissions && typeof permissions === 'object') {
    const entries = Object.entries(permissions);
    console.log(`Permissions (an object of ${entries.length}):`);
    for (const [name, value] of entries.filter(([key]) => isPlainName(key))) {
      console.log(
        `  ${name.padEnd(28)} ${typeof value === 'boolean' ? (value ? 'on' : 'off') : `(not on/off: ${typeof value})`}`,
      );
    }
    for (const line of oddLine(
      entries.filter(([key]) => !isPlainName(key)).length,
    )) {
      console.log(`  ${line}`);
    }
  } else {
    console.log(`Permissions: not a list or an object (${typeof permissions})`);
  }
}

async function main() {
  const exchange = await krakenClientFor(Number(process.argv[2]));
  let response: unknown;
  try {
    response = await exchange.privatePostGetApiKeyInfo({});
  } catch (error) {
    // Only the class: the message can carry what was sent, so no cause either
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`The call failed: ${(error as Error).constructor.name}`);
  }
  const result = (response as { result?: unknown } | undefined)?.result;
  if (!result || typeof result !== 'object') {
    throw new Error(`The answer has no result (${typeof response})`);
  }
  const fields = result as Record<string, unknown>;

  const keys = Object.keys(fields);
  const shownKeys = [
    ...keys.filter(isPlainName),
    ...oddLine(keys.filter((key) => !isPlainName(key)).length),
  ];
  console.log(`Fields in the answer: ${shownKeys.join(', ')}\n`);
  printPermissions(fields.permissions);
  console.log('');
  for (const field of SHOWN) {
    const value = fields[field];
    console.log(
      `${field.padEnd(12)} ${field in fields ? showValue(value) : '(not in the answer)'}`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'The script failed');
  process.exit(1);
});
