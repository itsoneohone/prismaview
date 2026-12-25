/**
 * Utility, not part of the app: measure what one of Kraken's read-only calls costs on a key's
 * rate-limit counter, and which tier the account is on.
 *
 * Run from apps/api, with the API server stopped (it shares the key's counter and nonces):
 *
 *   pnpm run kraken:rate-limit <accessKeyId> [ClosedOrders | TradesHistory | Ledgers]
 *
 * The call defaults to ClosedOrders. Ledgers needs "Query ledger entries" on the key.
 *
 * It reads the stored Kraken key with that id and decrypts it as the app does. Then:
 * 1. waits 60 s, so that the counter is empty;
 * 2. makes the call back to back until Kraken refuses one for its rate limit (at most 80);
 * 3. waits 10 s;
 * 4. does the same again;
 * 5. prints how many calls went through each time, and what each tier and cost would give.
 *
 * Every call only reads; at most two are refused. Nothing is written anywhere. The key and the
 * secret are never printed.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { kraken } from 'ccxt';
import { PrismaClient } from '@/generated/prisma/client';
import {
  ACCESS_KEY_ENCRYPTION_KEY,
  decryptSecret,
  parseEncryptionKey,
} from '@/access-key/secret-cipher';
import { isRateLimitError } from '@lib/exchange/shared/kraken-pacer';

const MAX_CALLS = 80;

/** Only calls that read. Nothing here can trade, cancel or move funds */
const CALLS = {
  ClosedOrders: 'privatePostClosedOrders',
  TradesHistory: 'privatePostTradesHistory',
  Ledgers: 'privatePostLedgers',
} as const;
type CallName = keyof typeof CALLS;

const isCallName = (name: string): name is CallName =>
  Object.hasOwn(CALLS, name);
const PAUSE_SECONDS = 10;

// Kraken's tiers: https://support.kraken.com/articles/206548367-what-are-the-api-rate-limits-#2
const TIERS = [
  { tier: 'Starter', maximum: 15, decay: 0.33 },
  { tier: 'Intermediate', maximum: 20, decay: 0.5 },
  { tier: 'Pro', maximum: 20, decay: 1 },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Call until Kraken refuses one for its rate limit. Any other error stops the script */
async function burst(exchange: kraken, call: CallName) {
  const startedAt = Date.now();
  let accepted = 0;
  while (accepted < MAX_CALLS) {
    try {
      await exchange[CALLS[call]]({});
      accepted += 1;
    } catch (error) {
      if (isRateLimitError(error)) {
        return {
          accepted,
          seconds: (Date.now() - startedAt) / 1000,
          refused: true,
        };
      }
      // Only the class: the message can carry what was sent, so no cause either
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`A call failed: ${(error as Error).constructor.name}`);
    }
  }
  return { accepted, seconds: (Date.now() - startedAt) / 1000, refused: false };
}

async function main() {
  const accessKeyId = Number(process.argv[2]);
  if (!Number.isInteger(accessKeyId)) {
    throw new Error('Give the id of a stored Kraken access key');
  }
  const call = process.argv[3] ?? 'ClosedOrders';
  if (!isCallName(call)) {
    throw new Error(
      `The call must be one of: ${Object.keys(CALLS).join(', ')}`,
    );
  }

  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
  });
  const stored = await prisma.accessKey.findUnique({
    where: { id: accessKeyId },
  });
  await prisma.$disconnect();
  if (!stored || stored.exchange !== 'KRAKEN' || stored.isDeleted) {
    throw new Error(`Access key ${accessKeyId} is not a stored Kraken key`);
  }
  const secret = decryptSecret(
    stored.secret,
    parseEncryptionKey(process.env[ACCESS_KEY_ENCRYPTION_KEY]),
  );

  // ccxt's own pacing off: the point is to reach the limit
  const exchange = new kraken({
    apiKey: stored.key,
    secret,
    enableRateLimit: false,
  });

  console.log(`Measuring ${call}. Waiting 60 s for the counter to empty...`);
  await sleep(60_000);
  const first = await burst(exchange, call);
  console.log(
    `First burst: ${first.accepted} calls went through in ${first.seconds.toFixed(1)} s`,
  );
  if (!first.refused) {
    console.log(
      `No refusal after ${MAX_CALLS} calls: the limit is higher than any known tier.`,
    );
    return;
  }

  await sleep(PAUSE_SECONDS * 1000);
  const second = await burst(exchange, call);
  console.log(
    `Second burst, after ${PAUSE_SECONDS} s: ${second.accepted} calls went through in ${second.seconds.toFixed(1)} s`,
  );

  // Rough predictions: the counter starts empty, and is taken as full after a refusal
  console.log('\nWhat each tier and cost would give (first, second):');
  const observed = [first.accepted, second.accepted];
  const rows = TIERS.flatMap(({ tier, maximum, decay }) =>
    [1, 2].map((cost) => {
      const predicted = [
        Math.floor((maximum + decay * first.seconds) / cost),
        Math.floor((decay * (PAUSE_SECONDS + second.seconds)) / cost),
      ];
      const distance =
        Math.abs(predicted[0] - observed[0]) +
        Math.abs(predicted[1] - observed[1]);
      return { tier, cost, predicted, distance };
    }),
  ).sort((a, b) => a.distance - b.distance);
  for (const { tier, cost, predicted, distance } of rows) {
    console.log(
      `  ${tier.padEnd(12)} cost ${cost}: ${predicted.join(', ')}  (off by ${distance})`,
    );
  }
  console.log(`\nClosest: ${rows[0].tier}, ${call} costs ${rows[0].cost}.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'The script failed');
  process.exit(1);
});
