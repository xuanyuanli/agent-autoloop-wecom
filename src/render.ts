// Card rendering and reply parsing for the WeCom smart-bot channel.
// Three forms for open asks:
// 1. Short detail (fits WeCom's 3-line quote_area) -> single button_interaction template card.
// 2. Long detail with button-compatible title/options -> full Markdown detail followed by a
//    compact button card (so nothing is truncated while one-click voting stays available).
// 3. Incompatible title/options (or cards="text") -> full Markdown with numbered options.
// Numeric replies ("2", "#12 2", "#12 2 补充说明") work in all forms.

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

export const DEFAULT_CHAT_RULES = ["企微对话", "微信对话"] as const;

export type RenderOptions = {
  chatRules?: readonly string[];
};

// WeCom clients visually truncate template_card.quote_area at ~3 lines (~45-55 CJK chars)
// with no way to expand. Anything longer or multi-line goes out as full Markdown first.
const QUOTE_MAX_CHARS = 45;
const QUOTE_MAX_LINES = 2;

const clip = (text: string, max: number) => ([...text].length <= max ? text : [...text].slice(0, max - 1).join("") + "…");

export function isChatRule(rule: string | null | undefined, opts?: RenderOptions) {
  const name = rule?.trim();
  if (!name) return false;
  const rules = opts?.chatRules?.length ? opts.chatRules : DEFAULT_CHAT_RULES;
  return rules.includes(name);
}

export function isChatCard(card: Pick<CardView, "kind" | "rule">, opts?: RenderOptions) {
  return card.kind === "notice" && isChatRule(card.rule, opts);
}

export function taskId(card: { id: number; version: number }) {
  return `al-${card.id}-v${card.version}`;
}

/** The chosen words, whether the answer came from a button (choice) or free text (answer). */
function chosenOf(card: CardView) {
  return card.choice === null ? card.answer : card.options[card.choice];
}

export function waitingForChoice(card: CardView) {
  const chosen = chosenOf(card);
  return chosen ? `你选了「${chosen}」，已记录，正在处理` : "已记录选择，正在处理";
}

/** A reference header so automated cards say which card they are about: "#53 标题". */
function refPlain(card: CardView) {
  const title = card.title.trim();
  return `#${card.id}${title ? ` ${clip(title, 24)}` : ""}`;
}
function refLine(card: CardView) {
  return `**${refPlain(card)}**`;
}

/** Daily chat replies speak directly without card numbers or rule-name headers (matching agent-autoloop-wechat). */
function chatSpokenText(card: CardView) {
  const title = card.title.trim();
  const text = card.text.trim();
  const hidden = !title || title === "回复" || (card.rule != null && title === card.rule.trim());
  if (text && (hidden || text.startsWith(title))) return text;
  if (title && text) return `**${title.replace(/^\*\*|\*\*$/g, "")}**\n\n${text}`;
  return text || title;
}

/** Automated task report header so scheduled/delegated reports stand apart visually from daily chat. */
function reportHeader(card: CardView) {
  const rule = card.rule?.trim();
  const title = card.title.trim();
  if (rule && title && title !== rule) {
    return `> 📋 **${rule}** · #${card.id}\n\n**${title.replace(/^\*\*|\*\*$/g, "")}**`;
  }
  if (rule) return `> 📋 **${rule}** · #${card.id}`;
  return refLine(card);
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

/** Full Markdown form: daily chat speaks plainly; automated reports carry a report header; open asks show options. */
export function renderMarkdown(card: CardView, opts?: RenderOptions) {
  if (card.kind === "ask" && card.state === "open" && card.options.length) {
    const example = Math.min(2, card.options.length);
    const options = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`);
    const forms = [
      "- 纯数字：`1`",
      `- \`#${card.id} ${example}\``,
      `- \`#${card.id} ${example} 补充说明\``,
    ];
    const rule = card.rule?.trim();
    const chatRules = opts?.chatRules?.length ? opts.chatRules : DEFAULT_CHAT_RULES;
    const badge = rule && !chatRules.includes(rule) ? `> ⚖️ **${rule}** · 待拍板` : "";
    return [
      badge,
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
  if (isChatCard(card, opts)) {
    return [chatSpokenText(card), outcome].filter(Boolean).join("\n\n");
  }
  return [reportHeader(card), card.text.trim(), outcome].filter(Boolean).join("\n\n");
}

/** Whether an open ask's title and options fit the button_interaction template card. */
export function fitsButtonCard(card: CardView) {
  if (card.state !== "open" || !card.options.length || card.options.length > 6) return false;
  if ([...card.title.trim()].length > 26) return false;
  const numbered = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`).join("\n");
  if ([...numbered].length > 112) return false;
  return card.options.every((option) => [...option].length <= 24);
}

/** Whether card.text fits inside WeCom's 3-line quote_area without client-side truncation. */
export function fitsQuoteArea(text: string) {
  const quote = plainQuoteText(text);
  if (!quote) return true;
  if ([...quote].length > QUOTE_MAX_CHARS) return false;
  return quote.split("\n").length <= QUOTE_MAX_LINES;
}

/** Full Markdown detail message sent right before a compact button card when quote_area would clip. */
export function renderAskDetail(card: CardView, opts?: RenderOptions) {
  const rule = card.rule?.trim();
  const chatRules = opts?.chatRules?.length ? opts.chatRules : DEFAULT_CHAT_RULES;
  const header = rule && !chatRules.includes(rule)
    ? `> ⚖️ **${rule}** · #${card.id} · 决策详情\n\n**${card.title.trim().replace(/^\*\*|\*\*$/g, "")}**`
    : refLine(card);
  return [header, card.text.trim()].filter(Boolean).join("\n\n");
}

/** Strip Markdown markers for template_card quote_area, which WeCom renders as plain text. */
function plainQuoteText(text: string) {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/^[ \t]*---+[ \t]*$/gm, "")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** button_interaction template card. Buttons carry the choice; full options listed in sub_title_text. */
export function buildButtonCard(card: CardView, opts?: RenderOptions & { separateDetail?: boolean }) {
  const numbered = card.options.map((option, index) => `${index + 1}. ${option}${index === card.recommend ? "（推荐）" : ""}`).join("\n");
  // WeCom renders only ~4 characters of a button label, so buttons carry just the number;
  // the full numbered options are listed in sub_title_text right above them.
  const buttons = card.options.map((_option, index) => ({
    text: `${index + 1}`,
    key: `choice-${index}`,
  }));
  const rule = card.rule?.trim();
  const chatRules = opts?.chatRules?.length ? opts.chatRules : DEFAULT_CHAT_RULES;
  const source = rule && !chatRules.includes(rule) ? `${rule} · ` : "";
  const hint = opts?.separateDetail ? "详情见上条，点按钮拍板" : "点按钮拍板";
  const template_card: Record<string, unknown> = {
    card_type: "button_interaction",
    main_title: { title: clip(card.title.trim(), 26), desc: `${source}卡片 #${card.id} · ${hint}` },
    sub_title_text: numbered,
    button_list: buttons,
    task_id: taskId(card),
  };
  if (!opts?.separateDetail) {
    const quote = plainQuoteText(card.text);
    if (quote) template_card.quote_area = { type: 0, title: "详情", quote_text: quote };
  }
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
