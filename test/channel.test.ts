// Integration test: a fake hub (HTTP) + a fake WeCom long-connection server (ws) drive the
// channel and assert send / click-answer / card-update / numeric reply / free chat / markdown
// fallback / media decrypt. `ws` is a devDependency used only as the test server.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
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
    options: { botId: "BOT", secret: "SEC", user: "USER", wsUrl, state: path.join(tmp, "state.json"), mediaDir: path.join(tmp, "media"), sourceKey: "srckey", hubUrl },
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
