import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretBox {
  encrypt(value: string): string;
  decrypt(value: string): string;
  /** HMAC-SHA256 (base64url) with a key derived from this one: CSRF tokens every replica computes alike. */
  mac(value: string): string;
}

/** AES-256-GCM; the stored form is base64(iv ‖ tag ‖ ciphertext). */
export function secretBox(key: Buffer): SecretBox {
  if (key.length !== 32) throw new Error("the encryption key must be 32 bytes (base64-encoded)");
  const macKey = createHash("sha256").update("hangar mac\0").update(key).digest();
  return {
    mac: (value) => createHmac("sha256", macKey).update(value).digest("base64url"),
    encrypt(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
    },
    decrypt(value) {
      const raw = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}

/**
 * `encryptionKey` (config or HANGAR_ENCRYPTION_KEY) when set; otherwise a key generated into
 * `dataDir/credentials.key`, which only works for a single broker replica.
 */
export function loadEncryptionKey(configured: string | undefined, dataDir: string): Buffer {
  if (configured) return Buffer.from(configured, "base64");
  const path = join(dataDir, "credentials.key");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  return Buffer.from(readFileSync(path, "utf8").trim(), "base64");
}

export const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");
