// Integration test: a fake hub (HTTP) + a fake WeCom long-connection server (ws) drive the
// channel and assert send / click-answer / card-update / numeric reply / free chat / markdown
// fallback / media decrypt. `ws` is a devDependency used only as the test server.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import wecom from "../channel.ts";

test("wecom channel end-to-end against fake hub and fake WeCom server", async () => {
  const delivered: any[] = [];
  const answers: any[] = [];
  const events: any[] = [];
  let cardQueue: any[] = [];

  const mediaKey = randomBytes(32);
  const aeskey = mediaKey.toString("base64");
  const iv = mediaKey.subarray(0, 16);
  const plain = Buffer.from("PNG-IMAGE-BYTES-FOR-TEST");
  const cipher = createCipheriv("aes-256-cbc", mediaKey, iv);
  cipher.setAutoPadding(false);
  const padLen = 32 - (plain.length % 32);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(padLen, padLen)])), cipher.final()]);

  const hubServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url.pathname === "/media") {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `filename="pic.png"` });
        res.end(encrypted);
        return;
      }
      if (url.pathname === "/v1/cards/next") {
        const card = cardQueue.shift() ?? null;
        if (card) return send(200, { card });
        setTimeout(() => send(200, { card: null }), 100);
        return;
      }
      const m = /^\/v1\/cards\/(\d+)\/(delivered|failed|answer)$/.exec(url.pathname);
      if (m) {
        const rec = { card: Number(m[1]), ...json };
        if (m[2] === "delivered") delivered.push(rec);
        else if (m[2] === "answer") answers.push(rec);
        return send(200, { changed: true });
      }
      if (url.pathname === "/v1/events") {
        events.push(json);
        return send(200, { event: events.length });
      }
      send(404, { error: "not found" });
    });
  });

  const sentFrames: any[] = [];
  let clientSock: any = null;
  let authed = false;
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (sock: any) => {
    clientSock = sock;
    sock.on("message", (data: Buffer) => {
      const f = JSON.parse(data.toString());
      const reqId = f.headers?.req_id;
      if (f.cmd === "aibot_subscribe") {
        authed = true;
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      } else if (f.cmd === "ping") {
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
      } else {
        sentFrames.push(f);
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      }
    });
  });
  const push = (frame: any) => clientSock.send(JSON.stringify(frame));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(pred: () => boolean, label: string, timeout = 5000) {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeout) throw new Error(`TIMEOUT: ${label}`);
      await sleep(20);
    }
  }

  await new Promise<void>((r) => hubServer.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hubServer.address() as any).port}`;
  const wsUrl = `ws://127.0.0.1:${(wss.address() as any).port}`;
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-test-"));
  const ac = new AbortController();
  const hub = {
    nextCard: async (wait: number) => (await fetch(`${hubUrl}/v1/cards/next?wait=${wait}`, { signal: ac.signal })).json(),
    delivered: async (card: number, version: number, ref: string | null) => {
      await fetch(`${hubUrl}/v1/cards/${card}/delivered`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version, ref }), signal: ac.signal });
    },
    failed: async (card: number, version: number, error: string) => {
      await fetch(`${hubUrl}/v1/cards/${card}/failed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version, error }), signal: ac.signal });
    },
    answer: async (card: number, body: unknown) => {
      await fetch(`${hubUrl}/v1/cards/${card}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ac.signal });
    },
  };

  const runPromise = wecom({
    hub,
    options: { botId: "BOT", secret: "SEC", user: "USER", wsUrl, state: path.join(tmp, "state.json"), mediaDir: path.join(tmp, "media"), sourceKey: "srckey", hubUrl, progress: false },
    log: () => {},
    signal: ac.signal,
  });
  runPromise.catch(() => {});

  try {
    await waitFor(() => authed, "auth");

    // short ask -> button card
    cardQueue.push({ id: 1, version: 1, ref: null, kind: "ask", state: "open", title: "选一个颜色", text: "试跑。", options: ["蓝色", "绿色"], recommend: 0, choice: null, answer: null, result: null, link: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "template_card"), "button card");
    const cardFrame = sentFrames.find((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "template_card");
    assert.equal(cardFrame.body.template_card.card_type, "button_interaction");
    assert.equal(cardFrame.body.template_card.task_id, "al-1-v1");
    assert.deepEqual(cardFrame.body.template_card.button_list.map((b: any) => b.text), ["1", "2"]);
    assert.equal(cardFrame.body.chatid, "USER");
    await waitFor(() => delivered.some((d) => d.card === 1), "delivered 1");

    // click -> answer + in-place update (nested template_card_event)
    push({ cmd: "aibot_event_callback", headers: { req_id: "evt-1" }, body: { msgid: "e1", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { card_type: "button_interaction", event_key: "choice-1", task_id: "al-1-v1" } } } });
    await waitFor(() => answers.some((a) => a.card === 1 && a.choice === 1), "click answer");
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_update_msg"), "card update");
    const upd = sentFrames.find((f) => f.cmd === "aibot_respond_update_msg");
    assert.equal(upd.headers.req_id, "evt-1");
    assert.equal(upd.body.template_card.task_id, "al-1-v1");

    // numeric reply on a second card
    cardQueue.push({ id: 2, version: 1, ref: null, kind: "ask", state: "open", title: "要不要改", text: "改超时吗", options: ["保持现状", "按方案B改"], recommend: 0, choice: null, answer: null, result: null, link: null });
    await waitFor(() => delivered.some((d) => d.card === 2), "delivered 2");
    push({ cmd: "aibot_msg_callback", headers: { req_id: "m2" }, body: { msgid: "m2", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "text", text: { content: "1" } } });
    await waitFor(() => answers.some((a) => a.card === 2 && a.choice === 0), "numeric answer");

    // free chat -> event
    push({ cmd: "aibot_msg_callback", headers: { req_id: "m3" }, body: { msgid: "m3", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "text", text: { content: "查一下最近提交" } } });
    await waitFor(() => events.some((e) => e.type === "wecom.message"), "chat event");
    assert.equal(events.find((e) => e.type === "wecom.message").id, "m3");

    // long-detail ask -> full markdown detail prelude + compact button card (no quote truncation)
    const longDetail = "背景说明。".repeat(120);
    cardQueue.push({ id: 3, version: 1, ref: null, kind: "ask", state: "open", rule: "CTO助理汇总", title: "长决策", text: longDetail, options: ["方案一", "方案二"], recommend: 1, choice: null, answer: null, result: null, link: null });
    await waitFor(() => delivered.some((d) => d.card === 3), "delivered 3");
    const detailIdx = sentFrames.findIndex((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "markdown" && f.body.markdown.content.includes(longDetail));
    const compactIdx = sentFrames.findIndex((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "template_card" && f.body.template_card.task_id === "al-3-v1");
    assert.ok(detailIdx >= 0 && compactIdx > detailIdx, "detail markdown precedes compact button card");
    assert.equal("quote_area" in sentFrames[compactIdx].body.template_card, false);
    assert.match(sentFrames[compactIdx].body.template_card.main_title.desc, /详情见上条/);

    // too many options (>6) -> pure markdown fallback with reply guide
    cardQueue.push({ id: 6, version: 1, ref: null, kind: "ask", state: "open", title: "多选决策", text: "选一个。", options: ["A", "B", "C", "D", "E", "F", "G"], recommend: 0, choice: null, answer: null, result: null, link: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "markdown" && f.body.markdown.content.includes("#6 多选决策") && f.body.markdown.content.includes("怎么回复")), "markdown fallback");

    // media -> download/decrypt/hold, then text composes detail
    push({ cmd: "aibot_msg_callback", headers: { req_id: "m4" }, body: { msgid: "m4", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "image", image: { url: `${hubUrl}/media`, aeskey } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.body?.stream?.content === "等待后续文字指令"), "waiting reply");
    push({ cmd: "aibot_msg_callback", headers: { req_id: "m5" }, body: { msgid: "m5", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "text", text: { content: "看看这个图" } } });
    await waitFor(() => events.some((e) => e.id === "m5"), "chat after media");
    const detail = events.find((e) => e.id === "m5").detail as string;
    const mediaLine = detail.split("\n").find((l) => l.includes("-> ")) ?? "";
    const mediaPath = /-> (.+)$/.exec(mediaLine)?.[1]?.trim();
    assert.ok(mediaPath, "media path in detail");
    assert.equal((await readFile(mediaPath!)).toString(), "PNG-IMAGE-BYTES-FOR-TEST");

    // enter_chat stays silent by default (no daily welcome spam)
    push({ cmd: "aibot_event_callback", headers: { req_id: "evt-enter" }, body: { msgid: "e-enter", aibotid: "BOT", chattype: "single", from: { userid: "USER" }, msgtype: "event", event: { eventtype: "enter_chat" } } });
    await sleep(150);
    assert.equal(sentFrames.some((f) => f.cmd === "aibot_respond_welcome_msg"), false);

    // other senders ignored
    const before = events.length;
    push({ cmd: "aibot_msg_callback", headers: { req_id: "m6" }, body: { msgid: "m6", aibotid: "BOT", chattype: "single", from: { userid: "SOMEONE_ELSE" }, msgtype: "text", text: { content: "不该处理" } } });
    await sleep(200);
    assert.equal(events.length, before);

    // daily chat notice renders plainly (no #id / rule prefix)
    cardQueue.push({ id: 4, version: 1, ref: null, kind: "notice", state: "closed", rule: "企微对话", title: "企微对话", text: "在，有什么事？", options: [], recommend: null, choice: null, answer: null, result: null, link: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content === "在，有什么事？"), "plain chat notice");

    // automated task report carries report badge and #id
    cardQueue.push({ id: 5, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理汇总", title: "今早巡检无故障", text: "一切正常。", options: [], recommend: null, choice: null, answer: null, result: null, link: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content?.includes("CTO助理汇总") && f.body.markdown.content.includes("#5")), "automated report notice");

    // done follow-up carries reference
    cardQueue.push({ id: 1, version: 3, ref: "wecom-1", kind: "ask", state: "done", title: "选一个颜色", text: "试跑。", options: ["蓝色", "绿色"], recommend: 0, choice: 1, answer: null, result: "你选了绿色，试跑通过", link: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "markdown" && f.body.markdown.content.includes("#1 选一个颜色 · 已执行：你选了绿色")), "referenced follow-up");
  } finally {
    ac.abort();
    await Promise.race([runPromise, sleep(500)]);
    hubServer.close();
    wss.close();
  }
});

test("wecom P0: streaming ACK/close, numeric ACK, click race fix, timeout fallback, and sourceKey cache", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-p0-"));
  const homeDir = path.join(tmp, "home");
  const runsDir = path.join(homeDir, "worker", "runs");
  await mkdir(runsDir, { recursive: true });
  await writeFile(path.join(homeDir, "config.json"), JSON.stringify({ source: { key: "key-v1" } }), "utf8");

  const prevHome = process.env.AGENT_AUTOLOOP_HOME;
  process.env.AGENT_AUTOLOOP_HOME = homeDir;

  const authHeaders: string[] = [];
  const delivered: any[] = [];
  const answers: any[] = [];
  const events: any[] = [];
  let cardQueue: any[] = [];
  let answerGate: Promise<void> | null = null;
  let failAnswer = false;
  let rejectKeyV1 = false;
  let failFinishForReq: string | null = null;
  let failUpdateForReq: string | null = null;
  let triggerDecidedOnAnswer = false;

  const hubServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url.pathname === "/v1/cards/next") {
        const card = cardQueue.shift() ?? null;
        if (card) return send(200, { card });
        setTimeout(() => send(200, { card: null }), 40);
        return;
      }
      const m = /^\/v1\/cards\/(\d+)\/(delivered|failed|answer)$/.exec(url.pathname);
      if (m) {
        const cardId = Number(m[1]);
        if (m[2] === "delivered") {
          delivered.push({ card: cardId, ...json });
          return send(200, { changed: true });
        }
        if (m[2] === "answer") {
          const respond = () => {
            if (failAnswer) return send(500, { error: "answer failed" });
            answers.push({ card: cardId, ...json });
            if (triggerDecidedOnAnswer) {
              cardQueue.push({
                id: cardId, version: 2, ref: `wecom-${cardId}`, kind: "ask", state: "decided",
                title: "竞态测试", text: "选一个", options: ["甲", "乙"], recommend: 0,
                choice: json.choice ?? 0, answer: null, result: null,
              });
            }
            send(200, { changed: true });
          };
          if (answerGate) void answerGate.then(respond);
          else respond();
          return;
        }
        return send(200, { changed: true });
      }
      if (url.pathname === "/v1/events") {
        const auth = String(req.headers.authorization ?? "");
        authHeaders.push(auth);
        if (rejectKeyV1 && auth === "Bearer key-v1") {
          return send(401, { error: "invalid key" });
        }
        events.push(json);
        return send(200, { event: events.length });
      }
      send(404, { error: "not found" });
    });
  });

  const sentFrames: any[] = [];
  let clientSock: any = null;
  let authed = false;
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (sock: any) => {
    clientSock = sock;
    sock.on("message", (data: Buffer) => {
      const f = JSON.parse(data.toString());
      const reqId = f.headers?.req_id;
      if (f.cmd === "aibot_subscribe") {
        authed = true;
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      } else if (f.cmd === "ping") {
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
      } else {
        sentFrames.push(f);
        if (f.cmd === "aibot_respond_msg" && f.body?.stream?.finish === true && reqId === failFinishForReq) {
          sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 40001, errmsg: "expired" }));
          return;
        }
        if (f.cmd === "aibot_respond_update_msg" && reqId === failUpdateForReq) {
          sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 40002, errmsg: "window expired" }));
          return;
        }
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      }
    });
  });
  const push = (frame: any) => clientSock.send(JSON.stringify(frame));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(pred: () => boolean, label: string, timeout = 5000) {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeout) throw new Error(`TIMEOUT: ${label}`);
      await sleep(20);
    }
  }

  await new Promise<void>((r) => hubServer.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hubServer.address() as any).port}`;
  const wsUrl = `ws://127.0.0.1:${(wss.address() as any).port}`;
  const ac = new AbortController();
  const hub = {
    nextCard: async (wait: number) => (await fetch(`${hubUrl}/v1/cards/next?wait=${wait}`, { signal: ac.signal })).json(),
    delivered: async (card: number, version: number, ref: string | null) => {
      await fetch(`${hubUrl}/v1/cards/${card}/delivered`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version, ref }), signal: ac.signal });
    },
    failed: async (card: number, version: number, error: string) => {
      await fetch(`${hubUrl}/v1/cards/${card}/failed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version, error }), signal: ac.signal });
    },
    answer: async (card: number, body: unknown) => {
      const res = await fetch(`${hubUrl}/v1/cards/${card}/answer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: ac.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    },
  };

  const runPromise = wecom({
    hub,
    options: {
      botId: "BOT",
      secret: "SEC",
      user: "USER",
      wsUrl,
      state: path.join(homeDir, "wecom-state.json"),
      mediaDir: path.join(homeDir, "media"),
      runsDir,
      hubUrl,
      chatRules: ["CTO助理"],
      streamMaxMs: 5000,
    },
    log: () => {},
    signal: ac.signal,
  });
  runPromise.catch(() => {});

  try {
    await waitFor(() => authed, "auth");

    // 1. Free chat -> instant ACK -> single open chat notice closes the stream with NO duplicate aibot_send_msg.
    push({ cmd: "aibot_msg_callback", headers: { req_id: "chat-1" }, body: { msgid: "c1", from: { userid: "USER" }, msgtype: "text", text: { content: "查一下状态" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-1" && f.body?.stream?.content === "收到，正在处理…"), "instant ACK chat-1");
    await waitFor(() => events.some((e) => e.id === "c1"), "event c1");
    const run1 = path.join(runsDir, "run-c1");
    await mkdir(run1, { recursive: true });
    await writeFile(path.join(run1, "context.json"), JSON.stringify({ events: [{ id: "c1" }] }), "utf8");
    await writeFile(path.join(run1, "stdout-1.log"), JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "mcp_pg-prod_query" } }) + "\n", "utf8");
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-1" && f.body?.stream?.content?.includes("正在查库…")), "progress update chat-1");

    // fyi:true chat notices arrive from kernel/decide.ts as state="closed", result=null.
    cardQueue.push({ id: 101, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理", title: "CTO助理", text: "一切正常。", options: [], recommend: null, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 101), "delivered 101");
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-1" && f.body?.stream?.finish === true && f.body.stream.content === "一切正常。"));
    assert.equal(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content === "一切正常。"), false);

    // 1b. Empty rendered chat notice (title === "回复") must not send empty aibot_send_msg.
    cardQueue.push({ id: 100, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理", title: "回复", text: "", options: [], recommend: null, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 100), "delivered 100");
    assert.equal(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content === ""), false);

    // 2. Multi-part chat notice closes stream with handoff text then sends markdown chunks.
    const run2 = path.join(runsDir, "run-c2");
    await mkdir(run2, { recursive: true });
    await writeFile(path.join(run2, "context.json"), JSON.stringify({ events: [{ id: "c2" }] }), "utf8");
    await writeFile(path.join(run2, "stdout-1.log"), JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file" } }) + "\n", "utf8");
    push({ cmd: "aibot_msg_callback", headers: { req_id: "chat-2" }, body: { msgid: "c2", from: { userid: "USER" }, msgtype: "text", text: { content: "给我长报告" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-2" && f.body?.stream?.content?.includes("正在查代码/资料…")), "matched chat-2");
    const longReply = "第一段。\n\n".repeat(400);
    cardQueue.push({ id: 102, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理", title: "CTO助理", text: longReply, options: [], recommend: null, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 102), "delivered 102");
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-2" && f.body?.stream?.finish === true && f.body.stream.content === "已处理，请查看下方回复。"));
    assert.ok(sentFrames.filter((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "markdown").length >= 2);

    // 3. Failed final respond_msg falls back to aibot_send_msg.
    const run3 = path.join(runsDir, "run-c3");
    await mkdir(run3, { recursive: true });
    await writeFile(path.join(run3, "context.json"), JSON.stringify({ events: [{ id: "c3" }] }), "utf8");
    await writeFile(path.join(run3, "stdout-1.log"), JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file" } }) + "\n", "utf8");
    failFinishForReq = "chat-3";
    push({ cmd: "aibot_msg_callback", headers: { req_id: "chat-3" }, body: { msgid: "c3", from: { userid: "USER" }, msgtype: "text", text: { content: "测试回退" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-3" && f.body?.stream?.content?.includes("正在查代码/资料…")), "matched chat-3");
    cardQueue.push({ id: 103, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理", title: "CTO助理", text: "回退发送的内容", options: [], recommend: null, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 103), "delivered 103");
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content === "回退发送的内容"));
    failFinishForReq = null;

    // 4. Chat ask closes stream with handoff text then sends button card.
    const runAsk = path.join(runsDir, "run-cask");
    await mkdir(runAsk, { recursive: true });
    await writeFile(path.join(runAsk, "context.json"), JSON.stringify({ events: [{ id: "c-ask" }] }), "utf8");
    await writeFile(path.join(runAsk, "stdout-1.log"), JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file" } }) + "\n", "utf8");
    push({ cmd: "aibot_msg_callback", headers: { req_id: "chat-ask" }, body: { msgid: "c-ask", from: { userid: "USER" }, msgtype: "text", text: { content: "帮我决定" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-ask" && f.body?.stream?.content?.includes("正在查代码/资料…")), "matched chat-ask");
    cardQueue.push({ id: 104, version: 1, ref: null, kind: "ask", state: "open", rule: "CTO助理", title: "选方案", text: "怎么搞？", options: ["方案A", "方案B"], recommend: 0, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 104), "delivered 104");
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-ask" && f.body?.stream?.finish === true && f.body.stream.content === "已处理，请查看下方回复。"));
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.msgtype === "template_card" && f.body.template_card.task_id === "al-104-v1"));

    // 5. Numeric reply: failure keeps card in open state & clears recentlyUpdated; retry sends ACK & succeeds without duplicate decided follow-up.
    failAnswer = true;
    push({ cmd: "aibot_msg_callback", headers: { req_id: "num-fail" }, body: { msgid: "nf1", from: { userid: "USER" }, msgtype: "text", text: { content: "1" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "num-fail" && f.body?.stream?.content === "已收到你的选择，正在处理…"), "numeric ACK on fail");
    await sleep(60);
    failAnswer = false;
    triggerDecidedOnAnswer = true;
    push({ cmd: "aibot_msg_callback", headers: { req_id: "num-1" }, body: { msgid: "n1", from: { userid: "USER" }, msgtype: "text", text: { content: "1" } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "num-1" && f.body?.stream?.content === "已收到你的选择，正在处理…"), "numeric ACK");
    await waitFor(() => answers.some((a) => a.card === 104 && a.choice === 0), "numeric answer 104 after retry");
    await waitFor(() => delivered.some((d) => d.card === 104 && d.version === 2), "decided delivered 104");
    assert.equal(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content?.includes("#104 竞态测试")), false, "no duplicate decided follow-up after numeric ACK");
    triggerDecidedOnAnswer = false;

    // 6. Button click sends card update immediately BEFORE gated hub.answer resolves, and suppresses duplicate decided follow-up.
    cardQueue.push({ id: 105, version: 1, ref: null, kind: "ask", state: "open", title: "竞态测试", text: "选一个", options: ["甲", "乙"], recommend: 0, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 105), "delivered 105");
    let releaseAnswer!: () => void;
    answerGate = new Promise<void>((resolve) => { releaseAnswer = resolve; });
    triggerDecidedOnAnswer = true;
    push({ cmd: "aibot_event_callback", headers: { req_id: "evt-race" }, body: { msgid: "er1", from: { userid: "USER" }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { event_key: "choice-1", task_id: "al-105-v1" } } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_update_msg" && f.headers?.req_id === "evt-race"), "early card update");
    assert.equal(answers.some((a) => a.card === 105), false, "card update fired before hub.answer completed");
    releaseAnswer();
    answerGate = null;
    await waitFor(() => delivered.some((d) => d.card === 105 && d.version === 2), "decided delivered 105");
    assert.equal(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content?.includes("#105 竞态测试")), false, "no duplicate decided follow-up");
    triggerDecidedOnAnswer = false;

    // 6b. Failed button click clears recentlyUpdated so a later decided card is not suppressed.
    cardQueue.push({ id: 107, version: 1, ref: null, kind: "ask", state: "open", title: "失败回滚", text: "选一个", options: ["甲", "乙"], recommend: 0, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 107), "delivered 107");
    failAnswer = true;
    push({ cmd: "aibot_event_callback", headers: { req_id: "evt-fail" }, body: { msgid: "ef1", from: { userid: "USER" }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { event_key: "choice-0", task_id: "al-107-v1" } } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_update_msg" && f.headers?.req_id === "evt-fail"), "card update evt-fail");
    await sleep(60);
    failAnswer = false;
    cardQueue.push({ id: 107, version: 2, ref: "wecom-107", kind: "ask", state: "decided", title: "失败回滚", text: "选一个", options: ["甲", "乙"], recommend: 0, choice: 0, answer: null, result: null });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content?.includes("#107 失败回滚")), "decided follow-up after failed click");

    // 6c. If aibot_respond_update_msg fails (missed 5s window) while hub.answer succeeds, decided follow-up MUST still be sent.
    cardQueue.push({ id: 108, version: 1, ref: null, kind: "ask", state: "open", title: "更新超时", text: "选一个", options: ["甲", "乙"], recommend: 0, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 108), "delivered 108");
    failUpdateForReq = "evt-upd-fail";
    let releaseUpdFail!: () => void;
    answerGate = new Promise<void>((resolve) => { releaseUpdFail = resolve; });
    triggerDecidedOnAnswer = true;
    push({ cmd: "aibot_event_callback", headers: { req_id: "evt-upd-fail" }, body: { msgid: "euf1", from: { userid: "USER" }, msgtype: "event", event: { eventtype: "template_card_event", template_card_event: { event_key: "choice-1", task_id: "al-108-v1" } } } });
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_update_msg" && f.headers?.req_id === "evt-upd-fail"), "failed update attempt");
    await sleep(40);
    releaseUpdFail();
    answerGate = null;
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content?.includes("#108 竞态测试")), "decided follow-up after failed card update");
    failUpdateForReq = null;
    triggerDecidedOnAnswer = false;

    // 7. sourceKey cache refreshes on 401 and succeeds with rotated key.
    await writeFile(path.join(homeDir, "config.json"), JSON.stringify({ source: { key: "key-v2" } }), "utf8");
    rejectKeyV1 = true;
    const beforeAuthLen = authHeaders.length;
    push({ cmd: "aibot_msg_callback", headers: { req_id: "chat-key" }, body: { msgid: "c-key", from: { userid: "USER" }, msgtype: "text", text: { content: "密钥轮换测试" } } });
    await waitFor(() => events.some((e) => e.id === "c-key"), "event c-key after 401 refresh");
    assert.deepEqual(authHeaders.slice(beforeAuthLen), ["Bearer key-v1", "Bearer key-v2"]);
  } finally {
    ac.abort();
    await Promise.race([runPromise, sleep(500)]);
    hubServer.close();
    wss.close();
    if (prevHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
    else process.env.AGENT_AUTOLOOP_HOME = prevHome;
  }
});

test("wecom P0: stream timeout degrades late chat notice to aibot_send_msg", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-to-"));
  const homeDir = path.join(tmp, "home");
  await mkdir(path.join(homeDir, "worker", "runs"), { recursive: true });
  const cardQueue: any[] = [];
  const delivered: any[] = [];
  const hubServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://x");
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      const send = (code: number, obj: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url.pathname === "/v1/cards/next") {
        const card = cardQueue.shift() ?? null;
        if (card) return send(200, { card });
        setTimeout(() => send(200, { card: null }), 30);
        return;
      }
      const m = /^\/v1\/cards\/(\d+)\/delivered$/.exec(url.pathname);
      if (m) { delivered.push({ card: Number(m[1]), ...json }); return send(200, { changed: true }); }
      if (url.pathname === "/v1/events") return send(200, { event: 1 });
      send(404, { error: "not found" });
    });
  });

  const sentFrames: any[] = [];
  let clientSock: any = null;
  let authed = false;
  const wss = new WebSocketServer({ port: 0 });
  wss.on("connection", (sock: any) => {
    clientSock = sock;
    sock.on("message", (data: Buffer) => {
      const f = JSON.parse(data.toString());
      const reqId = f.headers?.req_id;
      if (f.cmd === "aibot_subscribe") {
        authed = true;
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      } else if (f.cmd === "ping") {
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0 }));
      } else {
        sentFrames.push(f);
        sock.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: "ok" }));
      }
    });
  });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(pred: () => boolean, label: string, timeout = 3000) {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeout) throw new Error(`TIMEOUT: ${label}`);
      await sleep(20);
    }
  }
  await new Promise<void>((r) => hubServer.listen(0, "127.0.0.1", r));
  const hubUrl = `http://127.0.0.1:${(hubServer.address() as any).port}`;
  const wsUrl = `ws://127.0.0.1:${(wss.address() as any).port}`;
  const ac = new AbortController();
  const hub = {
    nextCard: async (wait: number) => (await fetch(`${hubUrl}/v1/cards/next?wait=${wait}`, { signal: ac.signal })).json(),
    delivered: async (card: number, version: number, ref: string | null) => {
      await fetch(`${hubUrl}/v1/cards/${card}/delivered`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ version, ref }), signal: ac.signal });
    },
    failed: async () => {},
    answer: async () => {},
  };
  const runPromise = wecom({
    hub,
    options: {
      botId: "BOT", secret: "SEC", user: "USER", wsUrl,
      state: path.join(homeDir, "wecom-state.json"),
      mediaDir: path.join(homeDir, "media"),
      runsDir: path.join(homeDir, "worker", "runs"),
      sourceKey: "srckey",
      hubUrl,
      chatRules: ["CTO助理"],
      streamMaxMs: 180,
    },
    log: () => {},
    signal: ac.signal,
  });
  runPromise.catch(() => {});
  try {
    await waitFor(() => authed, "auth");
    clientSock.send(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: "chat-to" }, body: { msgid: "c-to", from: { userid: "USER" }, msgtype: "text", text: { content: "慢任务" } } }));
    await waitFor(() => sentFrames.some((f) => f.cmd === "aibot_respond_msg" && f.headers?.req_id === "chat-to" && f.body?.stream?.finish === true && f.body.stream.content === "任务耗时较长，完成后会主动推送给你。"), "timeout close chat-to");
    cardQueue.push({ id: 106, version: 1, ref: null, kind: "notice", state: "closed", rule: "CTO助理", title: "CTO助理", text: "迟来的结果", options: [], recommend: null, choice: null, answer: null, result: null });
    await waitFor(() => delivered.some((d) => d.card === 106), "delivered 106");
    assert.ok(sentFrames.some((f) => f.cmd === "aibot_send_msg" && f.body?.markdown?.content === "迟来的结果"));
  } finally {
    ac.abort();
    await Promise.race([runPromise, sleep(500)]);
    hubServer.close();
    wss.close();
  }
});
