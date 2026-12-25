import { PrismaPg } from '@prisma/adapter-pg';
import { kraken } from 'ccxt';
import { PrismaClient } from '@/generated/prisma/client';
import {
  ACCESS_KEY_ENCRYPTION_KEY,
  decryptSecret,
  parseEncryptionKey,
} from '@/access-key/secret-cipher';

/**
 * A ccxt Kraken client for the stored key with this id, decrypted as the app does. ccxt's own
 * pacing is off: each script decides how fast to call. The key and the secret are never printed.
 */
export async function krakenClientFor(accessKeyId: number): Promise<kraken> {
  if (!Number.isInteger(accessKeyId)) {
    throw new Error('Give the id of a stored Kraken access key');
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
  return new kraken({ apiKey: stored.key, secret, enableRateLimit: false });
}
