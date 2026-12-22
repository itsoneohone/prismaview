import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * Encryption of access-key secrets at rest, with AES-256-GCM from Node's crypto.
 *
 * Plain functions with no Nest dependency; `SecretCipherService` wraps them for injection.
 */

/** Name of the environment variable that holds the encryption key */
export const ACCESS_KEY_ENCRYPTION_KEY = 'ACCESS_KEY_ENCRYPTION_KEY';

/** Command that makes a valid key */
export const ACCESS_KEY_ENCRYPTION_KEY_COMMAND = 'openssl rand -base64 32';

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 'v1';

/** Thrown when a stored secret cannot be decrypted. Never carries the stored value. */
export class SecretDecryptionError extends Error {
  constructor() {
    super('The stored access key secret cannot be decrypted');
    this.name = 'SecretDecryptionError';
  }
}

/**
 * Parse the encryption key: the base64 of exactly 32 bytes.
 *
 * `Buffer.from(value, 'base64')` never throws and skips characters it does not know, so the
 * decoded key must be 32 bytes long and encode back to the given text. The error names the
 * variable and how to make a key; it never includes the value.
 *
 * @param value The value of ACCESS_KEY_ENCRYPTION_KEY
 * @returns the 32-byte key
 */
export function parseEncryptionKey(value: string | undefined | null): Buffer {
  const help = `Set ${ACCESS_KEY_ENCRYPTION_KEY} to the base64 of 32 random bytes (make one with \`${ACCESS_KEY_ENCRYPTION_KEY_COMMAND}\`).`;

  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${ACCESS_KEY_ENCRYPTION_KEY} is not set. ${help}`);
  }

  const text = value.trim();
  const key = Buffer.from(text, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== text) {
    throw new Error(
      `${ACCESS_KEY_ENCRYPTION_KEY} is not the base64 of 32 bytes. ${help}`,
    );
  }

  return key;
}

/**
 * Encrypt a secret. Every call uses a fresh random IV, so the same secret gives a different
 * stored value each time.
 *
 * @param plain The secret
 * @param key The 32-byte key
 * @returns `v1:<iv>:<tag>:<ciphertext>`, each part in base64
 */
export function encryptSecret(plain: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: TAG_BYTES,
  });
  const ciphertext = Buffer.concat([
    cipher.update(plain, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

/**
 * Decrypt a value made by `encryptSecret`.
 *
 * Any failure (a plain-text value, another key, a changed value) throws the same
 * `SecretDecryptionError`, which does not include the stored value.
 *
 * @param stored The stored value
 * @param key The 32-byte key
 * @returns the secret
 */
export function decryptSecret(stored: string, key: Buffer): string {
  try {
    const parts = typeof stored === 'string' ? stored.split(':') : [];
    if (parts.length !== 4 || parts[0] !== VERSION) {
      throw new SecretDecryptionError();
    }
    const [, ivText, tagText, ciphertextText] = parts;
    const iv = Buffer.from(ivText, 'base64');
    const tag = Buffer.from(tagText, 'base64');
    const ciphertext = Buffer.from(ciphertextText, 'base64');
    if (
      iv.length !== IV_BYTES ||
      tag.length !== TAG_BYTES ||
      iv.toString('base64') !== ivText ||
      tag.toString('base64') !== tagText ||
      ciphertext.toString('base64') !== ciphertextText
    ) {
      throw new SecretDecryptionError();
    }

    const decipher = createDecipheriv(ALGORITHM, key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(tag);

    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new SecretDecryptionError();
  }
}
