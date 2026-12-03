import test from "node:test";
import assert from "node:assert/strict";
import { parseAnswer, fitsButtonCard, buildButtonCard, followUp, renderMarkdown, splitText } from "../src/render.ts";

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
test("short card fits button form", () => {
  assert.equal(fitsButtonCard(card()), true);
});
test("long text falls back to markdown", () => {
  assert.equal(fitsButtonCard(card({ text: "x".repeat(600) })), false);
});
test("buttons carry numbers and a stable task_id", () => {
  const c = buildButtonCard(card());
  assert.deepEqual((c.button_list as any[]).map((b) => b.text), ["1", "2"]);
  assert.equal(c.task_id, "al-1-v1");
});
test("follow-up carries #id and title", () => {
  const f = followUp(card({ state: "closed", result: "不处理（搁置）" }));
  assert.equal(f, "#1 选颜色 · 不处理（搁置）");
});
test("markdown ask shows reference and reply forms", () => {
  const m = renderMarkdown(card());
  assert.match(m, /\*\*#1 选颜色\*\*/);
  assert.match(m, /怎么回复/);
});
test("long markdown splits", () => {
  assert.ok(splitText("a".repeat(4000)).length > 1);
});
