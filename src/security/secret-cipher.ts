import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { registerRuntimeSecret } from "./redaction.js";

const SECRET_KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const PAYLOAD_VERSION = "v1";
const HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;
const SECRET_KEY_FILENAME = ".secret-key";

export class SecretCipherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretCipherError";
  }
}

export class SecretCipher {
  private readonly key: Buffer;

  constructor(key: Buffer) {
    if (key.length !== SECRET_KEY_BYTES) {
      throw new SecretCipherError(`Secret key must be exactly ${SECRET_KEY_BYTES} bytes`);
    }
    this.key = Buffer.from(key);
  }

  encrypt(plaintext: string, contextId: string): string {
    if (contextId.length === 0) {
      throw new SecretCipherError("Encryption contextId must be non-empty");
    }
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(contextId, "utf-8"));
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${PAYLOAD_VERSION}:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
  }

  decrypt(payload: string, contextId: string): string {
    if (contextId.length === 0) {
      throw new SecretCipherError("Decryption contextId must be non-empty");
    }
    const parts = payload.split(":");
    if (parts.length !== 4 || parts[0] !== PAYLOAD_VERSION) {
      throw new SecretCipherError("Unsupported or malformed encrypted payload format");
    }

    const iv = Buffer.from(parts[1], "hex");
    const authTag = Buffer.from(parts[2], "hex");
    const ciphertext = Buffer.from(parts[3], "hex");

    if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
      throw new SecretCipherError("Invalid IV or authentication tag length in encrypted payload");
    }

    try {
      const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
      decipher.setAAD(Buffer.from(contextId, "utf-8"));
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return decrypted.toString("utf-8");
    } catch {
      throw new SecretCipherError("Failed to decrypt secret payload");
    }
  }
}

function restrictFilePermissions(filePath: string): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    chmodSync(filePath, 0o600);
  } catch {
  }
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

function loadOrCreateSecretKeyFile(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = join(dataDir, SECRET_KEY_FILENAME);
  const generatedHex = randomBytes(SECRET_KEY_BYTES).toString("hex");

  try {
    writeFileSync(keyPath, `${generatedHex}\n`, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    restrictFilePermissions(keyPath);
    return generatedHex;
  } catch (error) {
    if (!isErrnoWithCode(error, "EEXIST")) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SecretCipherError(`Failed to initialize secret key file: ${reason}`);
    }
  }

  const existingHex = readFileSync(keyPath, "utf-8").trim();
  if (!HEX_64_REGEX.test(existingHex)) {
    throw new SecretCipherError("Persisted secret key file must contain 64 hexadecimal characters");
  }
  restrictFilePermissions(keyPath);
  return existingHex;
}

export function resolveSecretCipher(dataDir: string, env: NodeJS.ProcessEnv = process.env): SecretCipher {
  const envKey = env.MONITORA_SECRET_KEY?.trim();
  if (envKey && envKey.length > 0) {
    if (!HEX_64_REGEX.test(envKey)) {
      throw new SecretCipherError("MONITORA_SECRET_KEY must be a 64-character hexadecimal string");
    }
    registerRuntimeSecret(envKey);
    return new SecretCipher(Buffer.from(envKey, "hex"));
  }

  const fileKeyHex = loadOrCreateSecretKeyFile(dataDir);
  registerRuntimeSecret(fileKeyHex);
  return new SecretCipher(Buffer.from(fileKeyHex, "hex"));
}
