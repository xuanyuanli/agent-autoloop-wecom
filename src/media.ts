// Download and decrypt WeCom smart-bot media (image/file/video). Long-connection mode returns
// an encrypted download url (valid ~5 min) plus a per-url aeskey. AES-256-CBC, iv = key[0..16],
// PKCS#7 padding to a 32-byte block (so autoPadding must be off). Per the official SDK crypto.ts.
import { createDecipheriv } from "node:crypto";
import { mkdir, writeFile, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";

export function decryptFile(encrypted: Buffer, aesKey: string): Buffer {
  const key = Buffer.from(aesKey, "base64");
  const iv = key.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const out = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const pad = out[out.length - 1];
  if (pad < 1 || pad > 32 || pad > out.length) throw new Error(`企微媒体填充值非法：${pad}`);
  for (let i = out.length - pad; i < out.length; i++) {
    if (out[i] !== pad) throw new Error("企微媒体填充字节不一致");
  }
  return out.subarray(0, out.length - pad);
}

function nameFromDisposition(value: string | null): string | undefined {
  if (!value) return undefined;
  const utf8 = /filename\*=UTF-8''([^;\s]+)/i.exec(value);
  if (utf8) return decodeURIComponent(utf8[1]);
  const plain = /filename="?([^";\s]+)"?/i.exec(value);
  if (plain) return decodeURIComponent(plain[1]);
  return undefined;
}

const safeName = (name: string) => name.replace(/[^\w.\-一-龥]+/g, "_").slice(0, 80) || "file";

export type MediaResult = { kind: string; path: string; name: string };

/** Fetch, decrypt if needed, and save under dir. Returns the local path for the Agent to read. */
export async function downloadMedia(
  url: string,
  aesKey: string | undefined,
  dir: string,
  msgid: string,
  index: number,
  fallbackName: string,
  signal: AbortSignal,
): Promise<MediaResult> {
  await mkdir(dir, { recursive: true });
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`企微媒体下载失败：${response.status}`);
  const raw = Buffer.from(await response.arrayBuffer());
  const data = aesKey ? decryptFile(raw, aesKey) : raw;
  const name = safeName(nameFromDisposition(response.headers.get("content-disposition")) ?? fallbackName);
  const file = path.join(dir, `${safeName(msgid)}-${index}-${name}`);
  await writeFile(file, data);
  const kind = /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ? "图片" : /\.(mp4|mov|avi|mkv)$/i.test(name) ? "视频" : "文件";
  return { kind, path: file, name };
}

/** Remove media files older than 7 days; failures are silent. */
export async function pruneOldMedia(dir: string) {
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const file = path.join(dir, entry);
    try {
      const info = await stat(file);
      if (info.isFile() && info.mtimeMs < cutoff) await unlink(file);
    } catch {
      // ignore
    }
  }
}
