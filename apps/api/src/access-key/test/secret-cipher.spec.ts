import { randomBytes } from 'crypto';
import { ConfigService } from '@nestjs/config';
import {
  ACCESS_KEY_ENCRYPTION_KEY,
  SecretDecryptionError,
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
} from '@access-key/secret-cipher';
import { SecretCipherService } from '@access-key/secret-cipher.service';
import { TEST_ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/stubs';

// A ConfigService that answers only from the given values, whatever the environment holds
const configWith = (values: Record<string, string | undefined>) =>
  ({ get: (name: string) => values[name] }) as unknown as ConfigService;

// What an error thrown by fn says, or '' when fn does not throw
function errorMessageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
  return '';
}

describe('secret cipher', () => {
  const key = parseEncryptionKey(TEST_ACCESS_KEY_ENCRYPTION_KEY);
  const otherKey = randomBytes(32);
  const secret = 'kraken-secret/with+base64=chars and ünïcode';

  describe('encryptSecret() and decryptSecret()', () => {
    it('stores a value that is not the secret and does not contain it', () => {
      const stored = encryptSecret(secret, key);

      expect(stored).not.toEqual(secret);
      expect(stored).not.toContain(secret);
      expect(stored).not.toContain(Buffer.from(secret).toString('base64'));
      expect(stored).toMatch(
        /^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/,
      );
    });

    it('decrypts the secret intact', () => {
      expect(decryptSecret(encryptSecret(secret, key), key)).toEqual(secret);
      expect(decryptSecret(encryptSecret('', key), key)).toEqual('');
    });

    it('uses a fresh IV every time', () => {
      const first = encryptSecret(secret, key);
      const second = encryptSecret(secret, key);

      expect(first).not.toEqual(second);
      expect(first.split(':')[1]).not.toEqual(second.split(':')[1]);
      expect(Buffer.from(first.split(':')[1], 'base64')).toHaveLength(12);
      expect(Buffer.from(first.split(':')[2], 'base64')).toHaveLength(16);
    });

    it('cannot read a value made with another key', () => {
      const stored = encryptSecret(secret, otherKey);

      expect(() => decryptSecret(stored, key)).toThrow(SecretDecryptionError);
    });

    it('cannot read a tampered value', () => {
      const stored = encryptSecret(secret, key);
      const [version, iv, tag, ciphertext] = stored.split(':');
      const flip = (part: string) => {
        const bytes = Buffer.from(part, 'base64');
        bytes[0] ^= 1;
        return bytes.toString('base64');
      };

      for (const tampered of [
        [version, iv, tag, flip(ciphertext)],
        [version, iv, flip(tag), ciphertext],
        [version, flip(iv), tag, ciphertext],
        ['v2', iv, tag, ciphertext],
        [version, iv, tag],
      ]) {
        expect(() => decryptSecret(tampered.join(':'), key)).toThrow(
          SecretDecryptionError,
        );
      }
    });

    it('cannot read a plain-text value', () => {
      expect(() => decryptSecret(secret, key)).toThrow(SecretDecryptionError);
      expect(() => decryptSecret('', key)).toThrow(SecretDecryptionError);
    });

    it('does not put the stored value in the error', () => {
      const plain = 'plain-text-secret-from-before';
      const foreign = encryptSecret(secret, otherKey);

      for (const stored of [plain, foreign]) {
        const message = errorMessageOf(() => decryptSecret(stored, key));
        expect(message).not.toEqual('');
        expect(message).not.toContain(stored);
        expect(message).not.toContain(stored.split(':').pop());
      }
    });
  });

  describe('parseEncryptionKey()', () => {
    it('accepts the base64 of 32 bytes', () => {
      const value = randomBytes(32).toString('base64');

      expect(
        parseEncryptionKey(value).equals(Buffer.from(value, 'base64')),
      ).toBe(true);
    });

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['16 bytes', randomBytes(16).toString('base64')],
      ['33 bytes', randomBytes(33).toString('base64')],
      ['not base64', '!'.repeat(44)],
      [
        '32 bytes with extra characters',
        `${randomBytes(32).toString('base64')}%%`,
      ],
      ['the hex of 32 bytes', randomBytes(32).toString('hex')],
    ])('refuses a key that is %s', (_, value) => {
      const message = errorMessageOf(() => parseEncryptionKey(value));

      expect(message).toContain(ACCESS_KEY_ENCRYPTION_KEY);
      expect(message).toContain('openssl rand -base64 32');
      if (value) {
        expect(message).not.toContain(value);
      }
    });
  });

  describe('SecretCipherService', () => {
    it('encrypts and decrypts with the configured key', () => {
      const service = new SecretCipherService(
        configWith({
          [ACCESS_KEY_ENCRYPTION_KEY]: TEST_ACCESS_KEY_ENCRYPTION_KEY,
        }),
      );
      const stored = service.encrypt(secret);

      expect(stored).not.toEqual(secret);
      expect(service.decrypt(stored)).toEqual(secret);
      expect(decryptSecret(stored, key)).toEqual(secret);
    });

    it('cannot read a value encrypted under another key', () => {
      const service = new SecretCipherService(
        configWith({
          [ACCESS_KEY_ENCRYPTION_KEY]: TEST_ACCESS_KEY_ENCRYPTION_KEY,
        }),
      );
      const other = new SecretCipherService(
        configWith({
          [ACCESS_KEY_ENCRYPTION_KEY]: randomBytes(32).toString('base64'),
        }),
      );

      expect(() => service.decrypt(other.encrypt(secret))).toThrow(
        SecretDecryptionError,
      );
    });

    it.each([
      ['missing', undefined],
      ['not 32 bytes', randomBytes(31).toString('base64')],
    ])('cannot be built when the key is %s', (_, value) => {
      expect(
        () =>
          new SecretCipherService(
            configWith({ [ACCESS_KEY_ENCRYPTION_KEY]: value }),
          ),
      ).toThrow(ACCESS_KEY_ENCRYPTION_KEY);
    });
  });
});
