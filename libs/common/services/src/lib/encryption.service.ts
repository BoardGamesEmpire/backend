import { logFailure } from '@bge/logger';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';

@Injectable()
export class EncryptionService {
  private readonly logger = new Logger(EncryptionService.name);
  private readonly algorithm = 'aes-256-gcm';
  private readonly key: Buffer;

  constructor(private configService: ConfigService) {
    const secret = this.configService.get<string>('system.encryption_key');
    if (!secret) {
      throw new Error('DATA_ENCRYPTION_KEY is not defined in the configuration');
    }

    this.key = crypto.createHash('sha256').update(secret).digest();
  }

  /**
   * Encrypts a plaintext string with AES-256-GCM.
   * Returns `iv:tag:ciphertext` (all hex, colon-delimited) — everything
   * `decrypt` needs to reverse it.
   *
   * @param plainText value to encrypt
   * @returns `iv:tag:ciphertext`
   */
  encrypt(plainText: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv(this.algorithm, this.key, iv);

    const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  /**
   * Decrypts an encrypted string with AES-256-GCM.
   * Expects `iv:tag:ciphertext` format (all hex, colon-delimited).
   *
   * @param encryptedText value to decrypt
   * @returns decrypted plaintext
   */
  decrypt(encryptedText: string): string {
    const parts = encryptedText.split(':');
    if (parts.length !== 3) {
      throw new Error('Invalid encrypted text format');
    }

    try {
      return this.decipher(parts);
    } catch (error) {
      logFailure(this.logger, 'Decryption failed', error);
      throw new Error('Failed to decrypt data', { cause: error });
    }
  }

  /**
   * Decrypts as {@link decrypt} does, but answers `undefined` for a value it
   * cannot decrypt (a malformed value, or one encrypted under another key)
   * and logs nothing. For a caller that decrypts the same values again and
   * again and logs each failure once, with what it knows of the value: the
   * plugin secret store reveals on every reload of a plugin's secrets
   * (#581).
   *
   * @param encryptedText value to decrypt
   * @returns decrypted plaintext, or `undefined` when it does not decrypt
   */
  tryDecrypt(encryptedText: string): string | undefined {
    const parts = encryptedText.split(':');
    if (parts.length !== 3) {
      return undefined;
    }

    try {
      return this.decipher(parts);
    } catch {
      return undefined;
    }
  }

  /** Reverses `encrypt` from its three hex parts; throws when the tag does not authenticate. */
  private decipher([iv, tag, encrypted]: readonly string[]): string {
    const decipher = crypto.createDecipheriv(this.algorithm, this.key, Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(tag, 'hex'));

    return Buffer.concat([decipher.update(Buffer.from(encrypted, 'hex')), decipher.final()]).toString('utf8');
  }
}
