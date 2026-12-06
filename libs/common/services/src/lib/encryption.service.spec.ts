import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { EncryptionService } from './encryption.service';

const encryptionUnder = (key: string): EncryptionService =>
  new EncryptionService({ get: () => key } as unknown as ConfigService);

/** The value with its last hex digit changed, so its tag no longer authenticates it. */
const tampered = (encrypted: string): string => `${encrypted.slice(0, -1)}${encrypted.endsWith('0') ? '1' : '0'}`;

describe('EncryptionService', () => {
  const service = encryptionUnder('the-servers-own-key');
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    errorLog.mockRestore();
  });

  it('decrypts what it encrypted, and never stores the plaintext', () => {
    const encrypted = service.encrypt('a value');

    expect(encrypted).not.toContain('a value');
    expect(service.decrypt(encrypted)).toBe('a value');
  });

  it('logs and throws when a value was encrypted under another key', () => {
    const encrypted = encryptionUnder('another-key-entirely').encrypt('a value');

    expect(() => service.decrypt(encrypted)).toThrow('Failed to decrypt data');
    expect(errorLog).toHaveBeenCalledTimes(1);
  });

  describe('tryDecrypt (#581)', () => {
    it('decrypts what it encrypted (#581)', () => {
      expect(service.tryDecrypt(service.encrypt('a value'))).toBe('a value');
    });

    // The plugin secret store reveals the same secrets on every reload and
    // logs each failure once itself, so this logs nothing (#581).
    it.each([
      ['encrypted under another key', encryptionUnder('another-key-entirely').encrypt('a value')],
      ['not in the iv:tag:ciphertext format', 'not-ciphertext'],
      ['tampered with', tampered(service.encrypt('a value'))],
    ])('answers undefined for a value %s, logging nothing (#581)', (_case, encrypted) => {
      expect(service.tryDecrypt(encrypted)).toBeUndefined();
      expect(errorLog).not.toHaveBeenCalled();
    });
  });
});
