import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ACCESS_KEY_ENCRYPTION_KEY,
  decryptSecret,
  encryptSecret,
  parseEncryptionKey,
} from '@/access-key/secret-cipher';

/**
 * Encrypts and decrypts access-key secrets (AES-256-GCM).
 *
 * The key is read and checked once, when the service is built, so the app and the CLI refuse
 * to start when ACCESS_KEY_ENCRYPTION_KEY is missing or is not the base64 of 32 bytes.
 */
@Injectable()
export class SecretCipherService {
  private readonly key: Buffer;

  constructor(config: ConfigService) {
    this.key = parseEncryptionKey(
      config.get<string>(ACCESS_KEY_ENCRYPTION_KEY),
    );
  }

  /** Encrypt a secret for storage */
  encrypt(plain: string): string {
    return encryptSecret(plain, this.key);
  }

  /** Decrypt a stored secret. Throws `SecretDecryptionError` when it cannot be read. */
  decrypt(stored: string): string {
    return decryptSecret(stored, this.key);
  }
}
