// A minimal WebSocket client over node:http/https, zero dependency. Node's native (undici)
// WebSocket fails the handshake with some servers (e.g. WeCom openws, close 1006), while a raw
// HTTP/1.1 upgrade works. This implements just what the channel needs: text frames, ping/pong,
// close, client masking, and fragmented-message reassembly. HTTP/1.1 only, no proxy.
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";

type Listener = (ev: any) => void;

export class MiniWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  private socket: import("node:net").Socket | null = null;
  private buf: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragOpcode = 0;
  private listeners = new Map<string, Set<Listener>>();
  private closed = false;

  constructor(url: string) {
    const u = new URL(url);
    const tls = u.protocol === "wss:" || u.protocol === "https:";
    const mod = tls ? https : http;
    const key = crypto.randomBytes(16).toString("base64");
    const port = u.port ? Number(u.port) : tls ? 443 : 80;
    const req = mod.request({
      host: u.hostname,
      port,
      path: u.pathname + u.search || "/",
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
      },
      timeout: 15_000,
    });
    req.on("upgrade", (res, socket, head) => {
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      if (res.headers["sec-websocket-accept"] !== accept) {
        this.emit("error", { message: "WebSocket accept 校验失败" });
        socket.destroy();
        this.fail(1006);
        return;
      }
      this.socket = socket;
      this.readyState = 1;
      socket.setNoDelay(true);
      if (head && head.length) this.onData(head);
      socket.on("data", (d: Buffer) => this.onData(d));
      socket.on("close", () => this.fail(1006));
      socket.on("error", (e: Error) => {
        this.emit("error", { message: e.message });
        this.fail(1006);
      });
      this.emit("open", {});
    });
    req.on("response", (res) => {
      this.emit("error", { message: `WebSocket 握手返回 HTTP ${res.statusCode}` });
      res.resume();
      this.fail(1006);
    });
    req.on("error", (e: Error) => {
      this.emit("error", { message: e.message });
      this.fail(1006);
    });
    req.on("timeout", () => {
      this.emit("error", { message: "WebSocket 握手超时" });
      req.destroy();
      this.fail(1006);
    });
    req.end();
  }

  addEventListener(type: string, fn: Listener, opts?: { signal?: AbortSignal }) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
    if (opts?.signal) {
      const remove = () => set!.delete(fn);
      if (opts.signal.aborted) remove();
      else opts.signal.addEventListener("abort", remove, { once: true });
    }
  }

  private emit(type: string, ev: any) {
    const set = this.listeners.get(type);
    if (set) for (const fn of [...set]) fn(ev);
  }

  private fail(code: number) {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.socket?.destroy();
    this.socket = null;
    this.emit("close", { code, reason: "", wasClean: false });
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const frame = this.parseFrame();
      if (!frame) break;
      this.handleFrame(frame);
    }
  }

  private parseFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const b = this.buf;
    if (b.length < 2) return null;
    const fin = (b[0] & 0x80) !== 0;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      if (b.length < off + 2) return null;
      len = b.readUInt16BE(off);
      off += 2;
    } else if (len === 127) {
      if (b.length < off + 8) return null;
      const big = b.readBigUInt64BE(off);
      if (big > BigInt(64 * 1024 * 1024)) {
        this.fail(1009);
        return null;
      }
      len = Number(big);
      off += 8;
    }
    let maskKey: Buffer | null = null;
    if (masked) {
      if (b.length < off + 4) return null;
      maskKey = b.subarray(off, off + 4);
      off += 4;
    }
    if (b.length < off + len) return null;
    let payload = b.subarray(off, off + len);
    if (maskKey) {
      const un = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) un[i] = payload[i] ^ maskKey[i % 4];
      payload = un;
    }
    this.buf = b.subarray(off + len);
    return { fin, opcode, payload };
  }

  private handleFrame(f: { fin: boolean; opcode: number; payload: Buffer }) {
    if (f.opcode === 0x8) {
      // close
      this.sendFrame(0x8, Buffer.alloc(0));
      this.closed = true;
      this.readyState = 3;
      this.socket?.end();
      this.emit("close", { code: 1000, reason: "", wasClean: true });
      return;
    }
    if (f.opcode === 0x9) {
      this.sendFrame(0xa, f.payload); // ping -> pong
      return;
    }
    if (f.opcode === 0xa) return; // pong
    if (f.opcode === 0x1 || f.opcode === 0x2) {
      if (f.fin) {
        this.emit("message", { data: f.payload.toString("utf8") });
      } else {
        this.fragOpcode = f.opcode;
        this.fragments = [f.payload];
      }
      return;
    }
    if (f.opcode === 0x0) {
      this.fragments.push(f.payload);
      if (f.fin) {
        const full = Buffer.concat(this.fragments);
        this.fragments = [];
        this.emit("message", { data: full.toString("utf8") });
      }
      return;
    }
  }

  private sendFrame(opcode: number, payload: Buffer) {
    if (!this.socket || this.readyState !== 1) return;
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len <= 65535) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  send(data: string) {
    if (this.readyState !== 1) throw new Error("WebSocket not open");
    this.sendFrame(0x1, Buffer.from(data, "utf8"));
  }

  close() {
    if (this.readyState === 1) {
      this.readyState = 2;
      this.sendFrame(0x8, Buffer.alloc(0));
    }
    this.closed = true;
    this.readyState = 3;
    this.socket?.destroy();
    this.socket = null;
  }
}
