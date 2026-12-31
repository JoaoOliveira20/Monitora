import { createSign, generateKeyPairSync } from "node:crypto";

function encodeDerLength(length: number): Buffer {
  if (length < 0x80) {
    return Buffer.from([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(value: number | Buffer): Buffer {
  if (Buffer.isBuffer(value)) {
    const needsPad = value.length > 0 && (value[0] & 0x80) !== 0;
    return derTag(0x02, needsPad ? Buffer.concat([Buffer.from([0x00]), value]) : value);
  }
  if (value === 0) {
    return derTag(0x02, Buffer.from([0x00]));
  }
  const bytes: number[] = [];
  let n = value;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  if ((bytes[0] & 0x80) !== 0) {
    bytes.unshift(0x00);
  }
  return derTag(0x02, Buffer.from(bytes));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const bytes: number[] = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    const encoded: number[] = [val & 0x7f];
    val >>= 7;
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80);
      val >>= 7;
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, "utf-8"));
}

function derBitString(content: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), content]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00]);
}

function buildName(commonName: string): Buffer {
  const attr = derSequence([derOid("2.5.4.3"), derUtf8String(commonName)]);
  return derSequence([derSet([attr])]);
}

function buildExtensions(dnsName: string, ipv4?: string): Buffer {
  const entries: Buffer[] = [derTag(0x82, Buffer.from(dnsName, "ascii"))];
  if (ipv4) {
    const octets = ipv4.split(".").map(Number);
    entries.push(derTag(0x87, Buffer.from(octets)));
  }
  const sanValue = derTag(0x04, derSequence(entries));
  const sanExt = derSequence([derOid("2.5.29.17"), sanValue]);

  const basicConstraintsValue = derTag(0x04, derSequence([derTag(0x01, Buffer.from([0xff]))]));
  const basicConstraintsExt = derSequence([derOid("2.5.29.19"), derTag(0x01, Buffer.from([0xff])), basicConstraintsValue]);

  return derTag(0xa3, derSequence([basicConstraintsExt, sanExt]));
}

export interface GeneratedTestCert {
  keyPem: string;
  certPem: string;
}

export function generateSelfSignedCert(options: {
  commonName: string;
  notBefore: Date;
  notAfter: Date;
  ipv4San?: string;
}): GeneratedTestCert {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;

  const sha256WithRsa = derSequence([derOid("1.2.840.113549.1.1.11"), derNull()]);
  const version = derTag(0xa0, derInteger(2));
  const serial = derInteger(Math.floor(Math.random() * 1_000_000_000) + 1);
  const name = buildName(options.commonName);
  const validity = derSequence([derUtcTime(options.notBefore), derUtcTime(options.notAfter)]);
  const extensions = buildExtensions(options.commonName, options.ipv4San);

  const tbsCertificate = derSequence([version, serial, sha256WithRsa, name, validity, name, spkiDer, extensions]);

  const signer = createSign("sha256");
  signer.update(tbsCertificate);
  const signature = signer.sign(privateKey);

  const certDer = derSequence([tbsCertificate, sha256WithRsa, derBitString(signature)]);
  const base64 = certDer.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  const certPem = `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`;

  return { keyPem, certPem };
}
