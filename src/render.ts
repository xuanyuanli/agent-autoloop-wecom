// Card rendering and reply parsing for the WeCom smart-bot channel.
// Two forms: a button_interaction template card when everything fits the card's short fields,
// otherwise a full Markdown message with numbered options (the WeChat-style fallback, no info loss).
// Numeric replies ("2", "#12 2", "#12 2 补充说明") work in both forms.

export type CardView = {
  id: number;
  version: number;
  kind: "ask" | "notice";
  state: "open" | "decided" | "done" | "closed";
  title: string;
  text: string;
  options: string[];
  recommend: number | null;
  choice: number | null;
  answer: string | null;
  result: string | null;
  ref?: string | null;
  rule?: string | null;
  createdAt?: string | null;
};

export type OpenCard = { id: number; options: string[]; ref: string; title?: string; rule?: string };

const clip = (text: string, max: number) => ([...text].length <= max ? text : [...text].slice(0, max - 1).join("") + "…");

export function taskId(card: { id: number; version: number }) {
  return `al-${card.id}-v${card.version}`;
}

/** The chosen words, whether the answer came from a button (choice) or free text (answer). */
function chosenOf(card: CardView) {
  return card.choice === null ? card.answer : card.options[card.choice];
}

export function waitingForChoice(card: CardView) {
  const chosen = chosenOf(card);
  return chosen ? `你选了「${chosen}」，后台任务执行中，请等待` : "后台任务执行中，请等待";
}

/** A reference header so every message says which card it is about: "#53 · 标题". */
function refPlain(card: CardView) {
  const title = card.title.trim();
  return `#${card.id}${title ? ` ${clip(title, 24)}` : ""}`;
}
function refLine(card: CardView) {
  return `**${refPlain(card)}**`;
}

/** The outcome words alone (no reference), for composing messages. */
function followUpBody(card: CardView) {
  if (card.state === "decided") return waitingForChoice(card);
  if (card.state === "done") return `已执行${card.result ? `：${card.result}` : "。"}`;
  if (card.state === "closed" && card.result) return card.result;
  return "";
}

export function followUp(card: CardView) {
  const body = followUpBody(card);
  return body ? `${refPlain(card)} · ${body}` : "";
}

/** Full Markdown form: reference header, text, numbered options, and the reply forms accepted. */
export function renderMarkdown(card: CardView) {
  if (card.kind === "ask" && card.state === "open" && card.options.length) {
    const example = Math.min(2, card.options.length);
    const options = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`);
    const forms = [
      "- 纯数字：`1`",
      `- \`#${card.id} ${example}\``,
      `- \`#${card.id} ${example} 补充说明\``,
    ];
    return [
      refLine(card),
      card.text.trim(),
      options.join("\n"),
      "---",
      "**怎么回复**",
      forms.join("\n"),
      "纯数字只在只开着这一张时有效。整句刚好是某个选项的原文也可以。",
      "`2 补充说明` 这种没有 # 的，是聊天，这张卡还留着。",
    ].filter(Boolean).join("\n\n");
  }
  if (card.kind === "notice" && card.title.trim() === "回复") return "";
  const outcome = card.state === "open" ? "" : followUpBody(card);
  return [refLine(card), card.text.trim(), outcome].filter(Boolean).join("\n\n");
}

/** Whether a card fits the button form: short title/text/options, at most 6 buttons. */
export function fitsButtonCard(card: CardView) {
  if (card.state !== "open" || !card.options.length || card.options.length > 6) return false;
  if ([...card.title.trim()].length > 26) return false;
  if ([...card.text.trim()].length > 500) return false;
  const numbered = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`).join("\n");
  if ([...numbered].length > 112) return false;
  return card.options.every((option) => [...option].length <= 24);
}

/** button_interaction template card. Buttons carry the choice; full options listed in sub_title_text. */
export function buildButtonCard(card: CardView) {
  const numbered = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`).join("\n");
  // WeCom renders only ~4 characters of a button label, so buttons carry just the number;
  // the full numbered options are listed in sub_title_text right above them.
  const buttons = card.options.map((_option, index) => ({
    text: `${index + 1}`,
    key: `choice-${index}`,
  }));
  const template_card: Record<string, unknown> = {
    card_type: "button_interaction",
    main_title: { title: clip(card.title.trim(), 26), desc: `卡片 #${card.id} · 点按钮拍板` },
    sub_title_text: numbered,
    button_list: buttons,
    task_id: taskId(card),
  };
  if (card.text.trim()) template_card.quote_area = { type: 0, title: "详情", quote_text: card.text.trim() };
  return template_card;
}

/** The card shown right after a click: same task_id, buttons replaced by the recorded outcome. */
export function buildSettledCard(opts: { id: number; title: string; chosen: string | null; task_id: string }) {
  const outcome = opts.chosen ? `你选了「${opts.chosen}」，已记录，等待处理` : "已记录，等待处理";
  return {
    card_type: "button_interaction",
    main_title: { title: clip(opts.title.trim() || `卡片 #${opts.id}`, 26), desc: `卡片 #${opts.id} · 已拍板` },
    sub_title_text: clip(outcome, 112),
    button_list: [{ text: "已选择", key: "settled" }],
    task_id: opts.task_id,
  };
}

export type ParsedAnswer = { card: number; choice: number; text?: string };
const ANSWER_TEXT = 4000;

/** A bare number, the option's own words, or `#id n` plus optional words answers a card. */
export function parseAnswer(text: string, open: OpenCard[]): ParsedAnswer | null {
  const words = text.trim();
  if (!words || !open.length) return null;
  const pointed = /^#(\d+)\s+(\d+)(?:\s+([\s\S]+))?$/.exec(words);
  if (pointed) {
    const card = Number(pointed[1]);
    const found = open.find((item) => item.id === card);
    const choice = Number(pointed[2]) - 1;
    const note = pointed[3]?.trim();
    if (!found || choice < 0 || choice >= found.options.length) return null;
    return { card, choice, ...(note ? { text: [...note].slice(0, ANSWER_TEXT).join("") } : {}) };
  }
  if (open.length !== 1) return null;
  const only = open[0];
  if (/^\d+$/.test(words)) {
    const choice = Number(words) - 1;
    if (choice < 0 || choice >= only.options.length) return null;
    return { card: only.id, choice };
  }
  const matched = only.options.findIndex((option) => option === words);
  if (matched >= 0) return { card: only.id, choice: matched };
  return null;
}

export type SpokenRun = { id: number; rule: string; createdAt: string };

/** Suppress the trailing run-summary notice when an earlier card of the same run already spoke. */
export function isRedundantSummary(card: CardView, spoken: readonly SpokenRun[]) {
  if (card.ref) return false;
  if (card.kind !== "notice" || card.state !== "closed") return false;
  const rule = card.rule?.trim();
  const createdAt = card.createdAt?.trim();
  if (!rule || !createdAt) return false;
  if (card.title.trim() !== rule) return false;
  return spoken.some((prior) => prior.rule === rule && prior.createdAt === createdAt && prior.id < card.id);
}

export function recordSpoken(spoken: readonly SpokenRun[], card: CardView): SpokenRun[] {
  const rule = card.rule?.trim();
  const createdAt = card.createdAt?.trim();
  if (!rule || !createdAt) return [...spoken];
  return [...spoken.filter((item) => item.id !== card.id), { id: card.id, rule, createdAt }].slice(-20);
}

/** Split long Markdown on paragraph boundaries so one message stays under the transport limit. */
export function splitText(text: string, limit = 1800) {
  if ([...text].length <= limit) return [text];
  const parts: string[] = [];
  let rest = text;
  while ([...rest].length > limit) {
    const chars = [...rest];
    const window = chars.slice(0, limit).join("");
    const paragraph = window.lastIndexOf("\n\n");
    const line = window.lastIndexOf("\n");
    const cut = paragraph > limit / 4 ? paragraph : line > limit / 4 ? line : limit;
    parts.push(chars.slice(0, cut).join("").trimEnd());
    rest = chars.slice(cut).join("").trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}
