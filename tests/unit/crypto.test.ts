import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  decryptSecret,
  encryptSecret,
  ENCRYPTION_PREFIX,
  SecretDecryptionError,
} from '../../src/storage/crypto.js';

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);

const splitCiphertext = (value: string): [string, string, string] => {
  const parts = value.slice(ENCRYPTION_PREFIX.length).split(':');
  assert.equal(parts.length, 3);
  return [parts[0]!, parts[1]!, parts[2]!];
};

describe('crypto', () => {
  it('round-trips a secret through encryptSecret and decryptSecret', () => {
    const encrypted = encryptSecret('hello', KEY);
    assert.notEqual(encrypted, 'hello');
    assert.equal(decryptSecret(encrypted, KEY), 'hello');
  });

  it('rejects a truncated auth tag instead of decrypting', () => {
    const [ivHex, tagHex, dataHex] = splitCiphertext(encryptSecret('hello', KEY));
    const truncatedTag = tagHex.slice(0, 16);
    assert.equal(truncatedTag.length, 16);

    const tampered = `${ENCRYPTION_PREFIX}${ivHex}:${truncatedTag}:${dataHex}`;
    assert.throws(
      () => decryptSecret(tampered, KEY),
      (err: unknown) => err instanceof SecretDecryptionError && /auth tag/i.test(err.message)
    );
  });

  it('rejects decryption with the wrong key', () => {
    const encrypted = encryptSecret('hello', KEY);
    assert.throws(() => decryptSecret(encrypted, OTHER_KEY), SecretDecryptionError);
  });

  it('passes an unprefixed plain value through unchanged', () => {
    assert.equal(decryptSecret('plain-value', KEY), 'plain-value');
  });
});
