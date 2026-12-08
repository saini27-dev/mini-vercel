import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function getKey(): Buffer {
  const value = process.env.ENCRYPTION_KEY;
  if (!value || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error("ENCRYPTION_KEY must be a 32-byte hexadecimal value.");
  }
  return Buffer.from(value, "hex");
}

export function encrypt(plaintext: string): { ciphertext: string; iv: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: Buffer.concat([ciphertext, cipher.getAuthTag()]).toString("base64"),
    iv: iv.toString("base64")
  };
}

export function decrypt(ciphertext: string, iv: string): string {
  const payload = Buffer.from(ciphertext, "base64");
  if (payload.length < 16) throw new Error("Encrypted value is invalid.");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(iv, "base64"));
  decipher.setAuthTag(payload.subarray(payload.length - 16));
  return Buffer.concat([decipher.update(payload.subarray(0, -16)), decipher.final()]).toString("utf8");
}
