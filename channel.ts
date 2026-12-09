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
  buildButtonCard, buildSettledCard, fitsButtonCard, fitsQuoteArea, followUp, isRedundantSummary,
  parseAnswer, recordSpoken, renderAskDetail, renderMarkdown, splitText, taskId,
  type CardView, type OpenCard, type RenderOptions,
} from "./src/render.ts";
import { downloadMedia, pruneOldMedia, type MediaResult } from "./src/media.ts";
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

  const conn = createConnection({
    botId, secret,
    wsUrl: str(options.wsUrl) || DEFAULT_WS,
    log, signal,
    onFrame: (frame) => void handleFrame(frame).catch((error) => log(`企微消息处理出错：${error instanceof Error ? error.message : error}`)),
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
        if (card.state === "open") {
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
      if (i < parts.length - 1) await sleep(1500, signal);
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
      await hub.answer(answer.card, {
        choice: answer.choice,
        by: user,
        ref: found?.ref ?? `wecom-${answer.card}`,
        ...(answer.text ? { text: answer.text } : {}),
      }).catch((error) => log(`卡片 ${answer.card} 回答没交出去：${error instanceof Error ? error.message : error}`));
      await update((fresh) => {
        fresh.open = fresh.open.filter((item) => item.id !== answer.card);
        if (media.length) fresh.pending.push(...media);
      });
      return;
    }

    // Free chat: compose a task with any held media and the quote, then emit an event.
    const held = [...state.pending, ...media];
    const detail = composeDetail(text, held, quote);
    await update((fresh) => {
      fresh.pending = [];
    });
    if (!text.trim() && !held.length) return;
    await emit({ id: msgid || streamId(), text, detail });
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
      const state = await readState(file);
      const found = state.open.find((item) => item.id === cardId);
      const chosen = found?.options[choice] ?? null;
      await hub.answer(cardId, { choice, by: user, ref: found?.ref ?? `wecom-${cardId}` })
        .catch((error) => log(`卡片 ${cardId} 按钮回答没交出去：${error instanceof Error ? error.message : error}`));
      recentlyUpdated.add(cardId);
      await update((fresh) => {
        fresh.open = fresh.open.filter((item) => item.id !== cardId);
      });
      // Update the card in place within the 5s window so the user sees the recorded choice.
      await conn.request("aibot_respond_update_msg", {
        response_type: "update_template_card",
        template_card: buildSettledCard({ id: cardId, title: found?.title ?? "", chosen, task_id: task }),
      }, reqId).catch((error) => log(`卡片 ${cardId} 更新失败：${error instanceof Error ? error.message : error}`));
      return;
    }
    // feedback_event / others: nothing to do.
  }

  async function replyText(reqId: string, content: string) {
    await conn.request("aibot_respond_msg", { msgtype: "stream", stream: { id: streamId(), finish: true, content } }, reqId).catch(() => {});
  }

  async function emit(task: { id: string; text: string; detail: string }) {
    const source = await sourceKey();
    if (!source) throw new Error("本机 config.json 里没有来源密钥（source.key），无法投递对话事件");
    const base = (str(options.hubUrl) || process.env.AGENT_AUTOLOOP_PUBLIC_URL || "http://127.0.0.1:3350").replace(/\/$/, "");
    const response = await fetch(`${base}/v1/events`, {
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
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`事件没交出去：${response.status} ${text.slice(0, 200)}`);
    }
  }

  async function sourceKey(): Promise<string> {
    if (str(options.sourceKey)) return str(options.sourceKey);
    try {
      const home = process.env.AGENT_AUTOLOOP_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".agent-autoloop");
      const config = JSON.parse(await readFile(path.join(home, "config.json"), "utf8")) as { source?: { key?: string } };
      return config.source?.key ?? "";
    } catch {
      return "";
    }
  }
}

function trackDelivery(open: OpenCard[], card: CardView): OpenCard[] {
  if (card.state === "open") {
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
