// WeCom smart-bot channel (企业微信智能机器人 · 长连接 API 模式).
// Cards go out as button_interaction template cards (click to decide) or full Markdown with
// numbered options when the content is too long for a card. Free text becomes a `wecom.message`
// event for the chat rule; numeric replies ("2", "#12 2", "#12 2 说明") answer open cards.
// No public address, no keepalive: the long connection's heartbeat/reconnect is automatic.
//
// config.json channels.wecom:
//   { "use": "wecom", "key": "通道密钥", "botId": "…", "secret": "…", "user": "你的企微 userid" }
// rules.json channels.wecom: { "name": "企微", "answerers": ["你的企微 userid"] }
//
// Zero dependency; Node 24 runs the .ts directly. Only erasable TypeScript syntax is used.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createConnection, type Frame } from "./src/ws.ts";
import {
  buildButtonCard, buildSettledCard, fitsButtonCard, fitsQuoteArea, followUp, isChatCard, isChatRule, isRedundantSummary,
  parseAnswer, recordSpoken, renderAskDetail, renderMarkdown, splitText, taskId,
  type CardView, type OpenCard, type RenderOptions,
} from "./src/render.ts";
import { downloadMedia, pruneOldMedia, type MediaResult } from "./src/media.ts";
import { createProgressTracker, HANDOFF_TEXT, STREAM_MAX_MS } from "./src/progress.ts";
import { createStateWriter, readState, statePath, type Held } from "./src/state.ts";

type Context = {
  hub: {
    nextCard(wait: number): Promise<{ card: CardView | null }>;
    delivered(card: number, version: number, ref: string | null): Promise<unknown>;
    failed(card: number, version: number, error: string): Promise<unknown>;
    answer(card: number, body: { choice?: number; text?: string; by?: string; ref?: string }): Promise<unknown>;
  };
  options: Record<string, unknown>;
  log: (line: string) => void;
  signal: AbortSignal;
};

const WAITING = "等待后续文字指令";
const DEFAULT_WS = "wss://openws.work.weixin.qq.com";

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    timer.unref?.();
    const stop = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", stop, { once: true });
  });

const str = (v: unknown) => (typeof v === "string" ? v : "");
const streamId = () => `stream_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
// WeCom userid is case-insensitive; compare loosely so a differing case in callbacks still matches.
const sameUser = (id: unknown, user: string) => str(id).toLowerCase() === user.toLowerCase();

export default async function wecom({ hub, options, log, signal }: Context) {
  const botId = str(options.botId) || str(options.bot_id);
  const secret = str(options.secret);
  const user = str(options.user);
  if (!botId || !secret) throw new Error("企微通道要在 config.json 写 botId 和 secret（机器人长连接 API 模式的凭证）");
  if (!user) throw new Error("企微通道要在 config.json 写 user（你的企微 userid），用来过滤消息和确定单聊会话");

  const file = str(options.state) || statePath();
  const mediaDir = str(options.mediaDir) || path.join(path.dirname(file), "wecom-media");
  const runsDir = str(options.runsDir) || path.join(path.dirname(file), "worker", "runs");
  const streamMaxMs = typeof options.streamMaxMs === "number" && options.streamMaxMs > 0 ? options.streamMaxMs : STREAM_MAX_MS;
  const cardMode = str(options.cards) || "auto";
  const welcome = str(options.welcome).trim();
  const renderOpts: RenderOptions | undefined = Array.isArray(options.chatRules)
    ? { chatRules: options.chatRules.filter((x): x is string => typeof x === "string" && x.trim().length > 0) }
    : str(options.chatRule)
      ? { chatRules: [str(options.chatRule)] }
      : undefined;
  const update = createStateWriter(file);
  void pruneOldMedia(mediaDir).catch(() => {});

  const recentlyUpdated = new Set<number>();
  let pushHintShown = false;
  let cachedSourceKey = "";

  const conn = createConnection({
    botId, secret,
    wsUrl: str(options.wsUrl) || DEFAULT_WS,
    log, signal,
    onFrame: (frame) => void handleFrame(frame).catch((error) => log(`企微消息处理出错：${error instanceof Error ? error.message : error}`)),
  });

  const progress = createProgressTracker({
    runsDir,
    enabled: options.progress !== false,
    maxStreamMs: streamMaxMs,
    respond: (reqId, stream) => conn.request("aibot_respond_msg", { msgtype: "stream", stream }, reqId),
    log,
    signal,
  });

  await Promise.all([deliver(), conn.run()]);

  // ---- outbound: cards from the hub ----
  async function deliver() {
    while (!signal.aborted) {
      let card: CardView | null;
      try {
        ({ card } = await hub.nextCard(30));
      } catch (error) {
        if (signal.aborted) return;
        log(`领卡片失败：${error instanceof Error ? error.message : error}`);
        await sleep(10_000, signal);
        continue;
      }
      if (!card) continue;
      const state = await readState(file);
      if (isRedundantSummary(card, state.spoken)) {
        await hub.delivered(card.id, card.version, card.ref ?? `wecom-${card.id}`).catch(() => {});
        continue;
      }
      try {
        await update((fresh) => {
          fresh.open = trackDelivery(fresh.open, card!);
        });
        // fyi:true notice cards arrive as state="closed" with result=null (kernel/decide.ts).
        const isFreshNotice = card.kind === "notice" && (card.state === "open" || (card.state === "closed" && !card.result));
        if (isFreshNotice && isChatCard(card, renderOpts)) {
          const rendered = renderMarkdown(card, renderOpts);
          const parts = splitText(rendered);
          if (rendered.trim() && parts.length === 1 && await progress.tryFinishNext(rendered)) {
            // Single-bubble stream close succeeded; skip duplicate aibot_send_msg.
          } else {
            if (parts.length > 1) await progress.tryFinishNext(HANDOFF_TEXT);
            if (rendered.trim()) await sendMarkdown(rendered);
          }
        } else if (card.state === "open") {
          const chatAsk = card.kind === "ask" && isChatRule(card.rule, renderOpts);
          if (chatAsk) await progress.tryFinishNext(HANDOFF_TEXT);
          const useButtons = cardMode !== "text" && fitsButtonCard(card);
          if (useButtons) {
            const separateDetail = !fitsQuoteArea(card.text);
            if (separateDetail) {
              await sendMarkdown(renderAskDetail(card, renderOpts));
              await sleep(300, signal);
            }
            await sendTemplateCard(buildButtonCard(card, { ...renderOpts, separateDetail }));
          } else {
            await sendMarkdown(renderMarkdown(card, renderOpts));
          }
        } else {
          // A state change. WeCom cannot edit a sent bubble outside the 5s click window, so a
          // short follow-up message carries the outcome (the click itself already updated the card).
          if (recentlyUpdated.has(card.id) && card.state === "decided") {
            recentlyUpdated.delete(card.id);
          } else {
            const body = followUp(card) || renderMarkdown(card, renderOpts);
            if (body) await sendMarkdown(body);
            if (card.state === "done" || card.state === "closed") recentlyUpdated.delete(card.id);
          }
        }
        await hub.delivered(card.id, card.version, card.ref ?? `wecom-${card.id}`);
        await update((fresh) => {
          fresh.spoken = recordSpoken(fresh.spoken, card!);
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`卡片 ${card.id} 没发出去：${message}`);
        if (!pushHintShown && /会话|chat|frequency|846|not.*found|不存在/i.test(message)) {
          pushHintShown = true;
          log("提示：智能机器人主动推送要求你先在企微里给机器人发过一条消息。请先发一句话开通会话。");
        }
        await hub.failed(card.id, card.version, message).catch(() => {});
      }
    }
  }

  async function sendMarkdown(text: string) {
    const parts = splitText(text);
    for (let i = 0; i < parts.length; i++) {
      await conn.request("aibot_send_msg", { chatid: user, chat_type: 1, msgtype: "markdown", markdown: { content: parts[i] } });
      if (i < parts.length - 1) await sleep(450, signal);
    }
  }

  async function sendTemplateCard(template_card: Record<string, unknown>) {
    await conn.request("aibot_send_msg", { chatid: user, chat_type: 1, msgtype: "template_card", template_card });
  }

  // ---- inbound: messages and events over the long connection ----
  async function handleFrame(frame: Frame) {
    const reqId = frame.headers?.req_id ?? "";
    const body = frame.body ?? {};
    log(`企微入站帧 cmd=${frame.cmd ?? "(ack)"} kind=${body.event?.eventtype ?? body.msgtype ?? ""} key=${body.event?.template_card_event?.event_key ?? ""} task=${body.event?.template_card_event?.task_id ?? ""}`);
    if (frame.cmd === "aibot_msg_callback") await handleMessage(body, reqId);
    else if (frame.cmd === "aibot_event_callback") await handleEvent(body, reqId);
  }

  async function handleMessage(body: any, reqId: string) {
    if (!sameUser(body.from?.userid, user)) return;
    const msgid = str(body.msgid);
    const state = await readState(file);
    if (msgid && state.seen.includes(msgid)) return;
    if (msgid) await update((fresh) => {
      if (!fresh.seen.includes(msgid)) fresh.seen.push(msgid);
    });

    const kind = str(body.msgtype);
    // Media-only: download, hold, and ask for the next text instruction.
    if (kind === "image" || kind === "file" || kind === "video") {
      const held = await grabMedia(body, kind, msgid);
      if (held.length) {
        await update((fresh) => {
          fresh.pending.push(...held);
        });
        await replyText(reqId, WAITING);
      }
      return;
    }

    let text = "";
    const media: Held[] = [];
    if (kind === "text") text = str(body.text?.content);
    else if (kind === "voice") text = str(body.voice?.content);
    else if (kind === "mixed") {
      for (const item of body.mixed?.msg_item ?? []) {
        if (item.msgtype === "text") text += str(item.text?.content);
        else if (item.msgtype === "image") media.push(...(await grabMedia(item, "image", msgid)));
      }
    } else text = str(body.text?.content);

    const quote = str(body.quote?.text?.content);
    const answer = parseAnswer(text, state.open);
    if (answer) {
      const found = state.open.find((item) => item.id === answer.card);
      recentlyUpdated.add(answer.card);
      const ackTask = replyText(reqId, "已收到你的选择，正在处理…");
      const answerAndStateTask = hub.answer(answer.card, {
        choice: answer.choice,
        by: user,
        ref: found?.ref ?? `wecom-${answer.card}`,
        ...(answer.text ? { text: answer.text } : {}),
      }).then(
        async () => {
          await update((fresh) => {
            fresh.open = fresh.open.filter((item) => item.id !== answer.card);
            if (media.length) fresh.pending.push(...media);
          });
        },
        (error) => {
          recentlyUpdated.delete(answer.card);
          log(`卡片 ${answer.card} 回答没交出去：${error instanceof Error ? error.message : error}`);
        },
      );
      await Promise.all([ackTask, answerAndStateTask]);
      return;
    }

    // Free chat: compose a task with any held media and the quote, then emit an event.
    const held = [...state.pending, ...media];
    const detail = composeDetail(text, held, quote);
    await update((fresh) => {
      fresh.pending = [];
    });
    if (!text.trim() && !held.length) return;
    const eventId = msgid || streamId();
    if (progress.enabled) {
      progress.start({
        reqId,
        eventId,
        emit: () => emit({ id: eventId, text, detail }),
      });
    } else {
      await emit({ id: eventId, text, detail });
    }
  }

  async function grabMedia(container: any, kind: string, msgid: string): Promise<Held[]> {
    const part = container[kind] ?? {};
    const url = str(part.url);
    if (!url) return [];
    try {
      const result: MediaResult = await downloadMedia(url, str(part.aeskey) || undefined, mediaDir, msgid, 0, `${kind}.bin`, signal);
      return [result];
    } catch (error) {
      log(`企微媒体下载失败：${error instanceof Error ? error.message : error}`);
      return [];
    }
  }

  async function handleEvent(body: any, reqId: string) {
    const event = body.event ?? {};
    const type = str(event.eventtype);
    if (body.from?.userid && !sameUser(body.from.userid, user)) return;
    if (type === "enter_chat") {
      if (welcome) {
        await conn.request("aibot_respond_welcome_msg", { msgtype: "text", text: { content: welcome } }, reqId).catch(() => {});
      }
      return;
    }
    if (type === "template_card_event") {
      // Real wire format nests the payload: body.event.template_card_event.{event_key,task_id}.
      const tce = event.template_card_event ?? {};
      const key = str(tce.event_key);
      const task = str(tce.task_id);
      const matched = /^choice-(\d+)$/.exec(key);
      const idMatch = /^al-(\d+)-v\d+$/.exec(task);
      if (!matched || !idMatch) {
        log(`卡片事件键不识别：key=${key} task=${task}（忽略）`);
        return;
      }
      const cardId = Number(idMatch[1]);
      const choice = Number(matched[1]);
      recentlyUpdated.add(cardId);
      const state = await readState(file);
      const found = state.open.find((item) => item.id === cardId);
      const chosen = found?.options[choice] ?? null;
      // Update the card in place within the 5s window in parallel with hub.answer / disk write.
      // If updating fails (e.g. missed 5s window), clear recentlyUpdated so the hub's decided follow-up goes out.
      const updateCardTask = conn.request("aibot_respond_update_msg", {
        response_type: "update_template_card",
        template_card: buildSettledCard({ id: cardId, title: found?.title ?? "", chosen, task_id: task }),
      }, reqId).catch((error) => {
        recentlyUpdated.delete(cardId);
        log(`卡片 ${cardId} 更新失败：${error instanceof Error ? error.message : error}`);
      });
      const answerAndStateTask = hub.answer(cardId, { choice, by: user, ref: found?.ref ?? `wecom-${cardId}` })
        .then(
          async () => {
            await update((fresh) => {
              fresh.open = fresh.open.filter((item) => item.id !== cardId);
            });
          },
          (error) => {
            recentlyUpdated.delete(cardId);
            log(`卡片 ${cardId} 按钮回答没交出去：${error instanceof Error ? error.message : error}`);
          },
        );
      await Promise.all([updateCardTask, answerAndStateTask]);
      return;
    }
    // feedback_event / others: nothing to do.
  }

  async function replyText(reqId: string, content: string) {
    await conn.request("aibot_respond_msg", { msgtype: "stream", stream: { id: streamId(), finish: true, content } }, reqId).catch(() => {});
  }

  async function emit(task: { id: string; text: string; detail: string }) {
    const base = (str(options.hubUrl) || process.env.AGENT_AUTOLOOP_PUBLIC_URL || "http://127.0.0.1:3350").replace(/\/$/, "");
    const post = async (source: string) =>
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: { authorization: `Bearer ${source}`, "content-type": "application/json" },
        body: JSON.stringify({
          id: task.id,
          type: "wecom.message",
          summary: [...task.text].slice(0, 200).join(""),
          detail: task.detail,
        }),
        signal: AbortSignal.timeout(30_000),
      });
    let source = await sourceKey();
    if (!source) throw new Error("本机 config.json 里没有来源密钥（source.key），无法投递对话事件");
    let response = await post(source);
    if ((response.status === 401 || response.status === 403) && !str(options.sourceKey)) {
      cachedSourceKey = "";
      const refreshed = await sourceKey(true);
      if (refreshed && refreshed !== source) {
        source = refreshed;
        response = await post(source);
      }
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`事件没交出去：${response.status} ${text.slice(0, 200)}`);
    }
  }

  async function sourceKey(refresh = false): Promise<string> {
    if (str(options.sourceKey)) return str(options.sourceKey);
    if (cachedSourceKey && !refresh) return cachedSourceKey;
    try {
      const home = process.env.AGENT_AUTOLOOP_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".agent-autoloop");
      const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as { source?: { key?: string } };
      const key = typeof config.source?.key === "string" ? config.source.key : "";
      cachedSourceKey = key;
      return key;
    } catch {
      return "";
    }
  }
}

function trackDelivery(open: OpenCard[], card: CardView): OpenCard[] {
  if (card.kind === "ask" && card.state === "open") {
    const ref = card.ref ?? `wecom-${card.id}`;
    return [...open.filter((item) => item.id !== card.id), { id: card.id, options: card.options, ref, title: card.title, ...(card.rule ? { rule: card.rule } : {}) }];
  }
  return open.filter((item) => item.id !== card.id);
}

function composeDetail(text: string, held: Held[], quote: string): string {
  const lines: string[] = [];
  if (quote) lines.push(`（引用了之前的消息：${quote}）`);
  if (text.trim()) lines.push(text.trim());
  if (held.length) {
    lines.push("附件（已保存到本机，可直接读取）：");
    for (const item of held) {
      const label = item.transcript ? `${item.kind}「${item.name}」语音转写：${item.transcript}` : `${item.kind}「${item.name}」`;
      lines.push(`${label} -> ${item.path}`);
    }
  }
  return lines.join("\n").slice(0, 4000);
}
