import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { decryptFile } from "../src/media.ts";

test("AES-256-CBC media decrypt roundtrip (32-byte PKCS#7)", () => {
  const key = randomBytes(32);
  const iv = key.subarray(0, 16);
  const plain = Buffer.from("hello wecom media bytes");
  const pad = 32 - (plain.length % 32);
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  const enc = Buffer.concat([cipher.update(padded), cipher.final()]);
  const out = decryptFile(enc, key.toString("base64"));
  assert.equal(out.toString(), "hello wecom media bytes");
});

test("decrypt rejects bad padding", () => {
  const key = randomBytes(32);
  const iv = key.subarray(0, 16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  const enc = Buffer.concat([cipher.update(Buffer.alloc(32, 0)), cipher.final()]);
  assert.throws(() => decryptFile(enc, key.toString("base64")));
});
