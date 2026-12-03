// WeCom smart-bot long connection (WebSocket), zero dependency.
// Uses MiniWebSocket (raw node:https upgrade) because Node's native undici WebSocket fails the
// handshake with the WeCom openws endpoint (close 1006). Protocol per
// https://developer.work.weixin.qq.com/document/path/101833 and @wecom/aibot-node-sdk:
// subscribe -> auth ack -> 30s JSON ping -> msg/event callbacks.
// Only erasable TypeScript syntax is used so Node can strip types and run this file directly.
import { MiniWebSocket } from "./wsclient.ts";

export type Frame = {
  cmd?: string;
  headers?: { req_id?: string; [key: string]: unknown };
  body?: any;
  errcode?: number;
  errmsg?: string;
};

export type ConnOptions = {
  botId: string;
  secret: string;
  wsUrl: string;
  log: (line: string) => void;
  signal: AbortSignal;
  onFrame: (frame: Frame) => void;
};

const OPEN = 1;

export function createConnection(o: ConnOptions) {
  let ws: MiniWebSocket | null = null;
  let sockAbort: AbortController | null = null;
  let ready = false;
  let kicked = false;
  let attempts = 0;
  let missedPong = 0;
  let hb: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let seq = 0;
  let stopped = false;
  const pending = new Map<string, { resolve: (f: Frame) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();

  const rid = (prefix: string) => `${prefix}_${Date.now()}_${(seq++).toString(36)}${Math.random().toString(36).slice(2, 8)}`;

  function settle(reqId: string, frame: Frame) {
    const p = pending.get(reqId);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(reqId);
    if (frame.errcode) p.reject(new Error(`企微返回 ${frame.errcode}：${frame.errmsg ?? ""}`));
    else p.resolve(frame);
  }

  function failAll(reason: string) {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    pending.clear();
  }

  function send(frame: Frame) {
    if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(frame));
    else throw new Error("企微长连接未就绪");
  }

  /** Send a frame and wait for its ack (matched by req_id). Pass reqId to answer a callback. */
  function request(cmd: string, body: unknown, reqId?: string): Promise<Frame> {
    const id = reqId ?? rid(cmd);
    return new Promise<Frame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const cur = pending.get(id);
        if (cur && cur.timer === timer) {
          pending.delete(id);
          reject(new Error(`企微回执超时：${cmd}`));
        }
      }, 10_000);
      pending.set(id, { resolve, reject, timer });
      try {
        send({ cmd, headers: { req_id: id }, body });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function stopHeartbeat() {
    if (hb) clearInterval(hb);
    hb = null;
  }

  function startHeartbeat() {
    stopHeartbeat();
    missedPong = 0;
    hb = setInterval(() => {
      if (missedPong >= 2) {
        o.log("企微心跳连续无回应，判定连接已死，重连");
        cleanup();
        scheduleReconnect();
        return;
      }
      missedPong++;
      try {
        send({ cmd: "ping", headers: { req_id: rid("ping") } });
      } catch {
        cleanup();
        scheduleReconnect();
      }
    }, 30_000);
    hb.unref?.();
  }

  function cleanup() {
    ready = false;
    stopHeartbeat();
    failAll("企微长连接断开");
    sockAbort?.abort();
    sockAbort = null;
    ws?.close();
    ws = null;
  }

  function scheduleReconnect() {
    if (stopped || o.signal.aborted) return;
    if (reconnectTimer) return;
    // Being kicked by a newer connection: wait long so the two instances do not fight.
    const delay = kicked ? 300_000 : Math.min(1000 * 2 ** attempts, 30_000);
    attempts++;
    o.log(`企微长连接 ${delay / 1000}s 后重连（第 ${attempts} 次）`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      kicked = false;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  }

  function handle(frame: Frame) {
    const cmd = frame.cmd ?? "";
    const reqId = frame.headers?.req_id ?? "";
    if (cmd === "aibot_msg_callback" || cmd === "aibot_event_callback") {
      if (cmd === "aibot_event_callback" && frame.body?.event?.eventtype === "disconnected_event") {
        kicked = true;
        o.log("另一处建立了同机器人的长连接，本连接被服务端断开；5 分钟后尝试重连。同一机器人请只在一台电脑跑通道。");
        cleanup();
        scheduleReconnect();
        return;
      }
      o.onFrame(frame);
      return;
    }
    if (reqId.startsWith("aibot_subscribe")) {
      if (frame.errcode) {
        o.log(`企微认证失败 ${frame.errcode}：${frame.errmsg ?? ""}（检查 BotID / Secret，以及机器人是否开了长连接 API 模式）`);
        ws?.close();
      } else {
        ready = true;
        attempts = 0;
        startHeartbeat();
        o.log("企微长连接已认证，开始收发消息");
      }
      return;
    }
    if (reqId.startsWith("ping")) {
      missedPong = 0;
      return;
    }
    if (pending.has(reqId)) settle(reqId, frame);
  }

  function connect() {
    if (stopped || o.signal.aborted) return;
    sockAbort = new AbortController();
    const sig = sockAbort.signal;
    let sock: MiniWebSocket;
    try {
      sock = new MiniWebSocket(o.wsUrl);
    } catch (error) {
      o.log(`企微长连接创建失败：${error instanceof Error ? error.message : error}`);
      scheduleReconnect();
      return;
    }
    ws = sock;
    sock.addEventListener("open", () => {
      missedPong = 0;
      try {
        send({ cmd: "aibot_subscribe", headers: { req_id: rid("aibot_subscribe") }, body: { bot_id: o.botId, secret: o.secret } });
      } catch (error) {
        o.log(`企微认证帧发送失败：${error instanceof Error ? error.message : error}`);
      }
    }, { signal: sig });
    sock.addEventListener("message", (ev: any) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(ev.data)) as Frame;
      } catch {
        return;
      }
      handle(frame);
    }, { signal: sig });
    sock.addEventListener("close", () => {
      if (ws !== sock) return;
      cleanup();
      scheduleReconnect();
    }, { signal: sig });
    sock.addEventListener("error", () => {
      // close follows; nothing to do here.
    }, { signal: sig });
  }

  function run(): Promise<void> {
    return new Promise<void>((resolve) => {
      const onAbort = () => {
        stopped = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        cleanup();
        resolve();
      };
      if (o.signal.aborted) return onAbort();
      o.signal.addEventListener("abort", onAbort, { once: true });
      connect();
    });
  }

  return {
    request,
    run,
    get ready() {
      return ready;
    },
  };
}
