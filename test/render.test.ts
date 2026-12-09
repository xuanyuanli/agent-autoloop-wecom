import test from "node:test";
import assert from "node:assert/strict";
import {
  parseAnswer, fitsButtonCard, fitsQuoteArea, buildButtonCard, followUp, renderAskDetail, renderMarkdown, splitText,
} from "../src/render.ts";

const card = (over: Record<string, unknown> = {}) => ({
  id: 1, version: 1, kind: "ask" as const, state: "open" as const,
  title: "选颜色", text: "试试", options: ["蓝色", "绿色"], recommend: 0,
  choice: null, answer: null, result: null, ref: null, ...over,
});
const open = [{ id: 1, options: ["蓝色", "绿色"], ref: "r" }];

test("bare number answers the single open card", () => {
  assert.deepEqual(parseAnswer("1", open), { card: 1, choice: 0 });
});
test("pointed reply with note", () => {
  assert.deepEqual(parseAnswer("#1 2 补充", open), { card: 1, choice: 1, text: "补充" });
});
test("number followed by words is chat, not an answer", () => {
  assert.equal(parseAnswer("2 补充", open), null);
});
test("bare number ignored when several cards open", () => {
  assert.equal(parseAnswer("1", [...open, { id: 2, options: ["x"], ref: "r" }]), null);
});
test("exact option words answer", () => {
  assert.deepEqual(parseAnswer("绿色", open), { card: 1, choice: 1 });
});
test("short card fits button form and quote area", () => {
  assert.equal(fitsButtonCard(card()), true);
  assert.equal(fitsQuoteArea("试试"), true);
});
test("long or multi-line text does not fit quote area but card still allows buttons", () => {
  assert.equal(fitsButtonCard(card({ text: "x".repeat(600) })), true);
  assert.equal(fitsQuoteArea("x".repeat(60)), false);
  assert.equal(fitsQuoteArea("第一行\n第二行\n第三行"), false);
  assert.equal(fitsButtonCard(card({ options: ["a", "b", "c", "d", "e", "f", "g"] })), false);
});
test("separateDetail mode omits quote_area and points to preceding detail message", () => {
  const detail = renderAskDetail(card({ id: 109, rule: "CTO助理汇总", title: "3项已定案待办", text: "第一项\n第二项\n第三项" }));
  assert.equal(detail, "> ⚖️ **CTO助理汇总** · #109 · 决策详情\n\n**3项已定案待办**\n\n第一项\n第二项\n第三项");
  const c = buildButtonCard(card({ id: 109, rule: "CTO助理汇总", title: "3项已定案待办", text: "第一项\n第二项\n第三项" }), { separateDetail: true });
  assert.equal((c.main_title as any).desc, "CTO助理汇总 · 卡片 #109 · 详情见上条，点按钮拍板");
  assert.equal("quote_area" in c, false);
});
test("buttons carry numbers and a stable task_id", () => {
  const c = buildButtonCard(card());
  assert.deepEqual((c.button_list as any[]).map((b) => b.text), ["1", "2"]);
  assert.equal(c.task_id, "al-1-v1");
});
test("follow-up carries #id and title", () => {
  const f = followUp(card({ state: "closed", result: "不处理（搁置）" }));
  assert.equal(f, "#1 选颜色 · 不处理（搁置）");
  const d = followUp(card({ state: "decided", choice: 1 }));
  assert.equal(d, "#1 选颜色 · 你选了「绿色」，已记录，正在处理");
});
test("markdown ask shows reference and reply forms", () => {
  const m = renderMarkdown(card());
  assert.match(m, /\*\*#1 选颜色\*\*/);
  assert.match(m, /怎么回复/);
});
test("long markdown splits", () => {
  assert.ok(splitText("a".repeat(4000)).length > 1);
});
test("daily chat notice renders plainly without #id or rule header", () => {
  const plain = renderMarkdown(card({
    id: 93, kind: "notice", state: "closed", rule: "企微对话",
    title: "企微对话", text: "在，有什么需要我处理？", options: [],
  }));
  assert.equal(plain, "在，有什么需要我处理？");

  const multi = renderMarkdown(card({
    id: 94, kind: "notice", state: "closed", rule: "企微对话",
    title: "第一行摘要", text: "第一行摘要\n\n第二段详情。", options: [],
  }));
  assert.equal(multi, "第一行摘要\n\n第二段详情。");

  const titled = renderMarkdown(card({
    id: 95, kind: "notice", state: "closed", rule: "微信对话",
    title: "补充说明", text: "详细内容", options: [],
  }));
  assert.equal(titled, "**补充说明**\n\n详细内容");
});
test("automated task report notice carries clear report badge and #id", () => {
  const report = renderMarkdown(card({
    id: 96, kind: "notice", state: "closed", rule: "CTO助理汇总",
    title: "今日巡检无故障", text: "线上一切正常。", options: [],
  }));
  assert.equal(report, "> 📋 **CTO助理汇总** · #96\n\n**今日巡检无故障**\n\n线上一切正常。");
});
test("automated ask button card includes rule label in desc and strips markdown in quote_area", () => {
  const c = buildButtonCard(card({
    id: 12,
    rule: "CTO助理汇总",
    text: "概况正常。\n\n---\n\n**需决定**\n- 检查 `nginx.conf` 配置",
  }));
  assert.equal((c.main_title as any).desc, "CTO助理汇总 · 卡片 #12 · 点按钮拍板");
  assert.equal((c.quote_area as any).quote_text, "概况正常。\n\n需决定\n- 检查 nginx.conf 配置");
});
