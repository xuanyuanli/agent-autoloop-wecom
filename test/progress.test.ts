import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ACK_TEXT,
  DONE_TEXT,
  ERROR_TEXT,
  TIMEOUT_TEXT,
  createProgressTracker,
  formatProgressContent,
  mapToolStatus,
  parseStreamLine,
  readNewCompleteLines,
  type StreamPayload,
} from "../src/progress.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, label: string, timeout = 3000) {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeout) throw new Error(`TIMEOUT: ${label}`);
    await sleep(15);
  }
}

test("mapToolStatus maps tools and paths to human-readable status", () => {
  assert.equal(mapToolStatus("mcp_pg-prod_query"), "正在查库…");
  assert.equal(mapToolStatus("run_sql"), "正在查库…");
  assert.equal(mapToolStatus("call_mcp_tool", { ServerName: "pg-prod", ToolName: "query" }), "正在查库…");

  for (const name of ["read_file", "view_file", "list_dir", "find_by_name", "grep_search", "mcp_agy-fast_fast_batch_search", "quick_outline", "read_slices"]) {
    assert.equal(mapToolStatus(name), "正在查代码/资料…", name);
  }
  for (const name of ["run_command", "mcp_agy-fast_fast_run_checks", "mcp_git-bash_run_bash"]) {
    assert.equal(mapToolStatus(name), "正在执行命令…", name);
  }

  assert.equal(mapToolStatus("edit_file", { Path: "d:/repo/memory/pending-backlog.md" }), "正在更新待办/记忆…");
  assert.equal(mapToolStatus("write_file", { Path: "d:/repo/memory/cto-memory.md" }), "正在更新待办/记忆…");
  assert.equal(mapToolStatus("apply_edits", { edits: [{ path: "memory/pending-backlog.md" }] }), "正在更新待办/记忆…");
  assert.equal(mapToolStatus("replace_file_content", { TargetFile: "docs/inspection-2026-12-30.md" }), "正在写入巡检报告…");
  assert.equal(mapToolStatus("multi_replace_file_content", { TargetFile: "src/app.ts" }), "正在处理文件…");

  assert.equal(mapToolStatus("search_web"), "正在联网检索…");
  assert.equal(mapToolStatus("read_url_content"), "正在联网检索…");
  assert.equal(mapToolStatus("invoke_subagent"), "正在委派子任务…");
  assert.equal(mapToolStatus("something_else"), "正在调用工具…");
});

test("parseStreamLine handles tool updates, split agent_response deltas, malformed JSON, and result", () => {
  assert.equal(parseStreamLine("{half-json"), null);
  assert.equal(parseStreamLine(""), null);

  assert.deepEqual(
    parseStreamLine(JSON.stringify({
      event: "step_update",
      step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "a.ts" } } },
    })),
    { kind: "status", label: "正在查代码/资料…" },
  );

  // Non-ACTIVE tool updates are ignored.
  assert.equal(
    parseStreamLine(JSON.stringify({
      event: "step_update",
      step_update: { step_type: "tool", state: "DONE", tool_name: "read_file" },
    })),
    null,
  );

  // Split token across two deltas.
  const tail = { text: "" };
  assert.equal(
    parseStreamLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "准备发送 task." } }), tail),
    null,
  );
  assert.deepEqual(
    parseStreamLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "engineer 任务" } }), tail),
    { kind: "status", label: "正在派单/整理回复…" },
  );
  // After match, unrelated follow-up delta should not re-trigger from stale buffer.
  assert.equal(
    parseStreamLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "完成。" } }), tail),
    null,
  );

  assert.deepEqual(
    parseStreamLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "```agent-autoloop\n{}" } }), { text: "" }),
    { kind: "status", label: "正在派单/整理回复…" },
  );

  assert.deepEqual(parseStreamLine(JSON.stringify({ event: "result", status: "OK" })), { kind: "result", isError: false });
  assert.deepEqual(parseStreamLine(JSON.stringify({ event: "result", status: "ERROR" })), { kind: "result", isError: true });
});

test("readNewCompleteLines buffers partial lines and preserves UTF-8", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-jsonl-"));
  const file = path.join(tmp, "stdout-1.log");

  await writeFile(file, '{"msg":"你好', "utf8");
  const r1 = await readNewCompleteLines(file, 0);
  assert.deepEqual(r1, { lines: [], offset: 0 });

  await appendFile(file, '世界"}\n{"msg":"half', "utf8");
  const r2 = await readNewCompleteLines(file, r1.offset);
  assert.deepEqual(r2.lines, ['{"msg":"你好世界"}']);
  assert.ok(r2.offset > 0);

  await appendFile(file, '2"}\n', "utf8");
  const r3 = await readNewCompleteLines(file, r2.offset);
  assert.deepEqual(r3.lines, ['{"msg":"half2"}']);
});

test("formatProgressContent caps history to maxLines", () => {
  const steps = ["1", "2", "3", "4", "5", "6"];
  const text = formatProgressContent(steps, 5);
  assert.equal(text.includes("- 1"), false);
  assert.equal(text.includes("- 2"), true);
  assert.equal(text.includes("- 6"), true);
});

test("progress tracker sends instant ACK, tails stdout-1.log with dedup+throttle, and closes on tryFinishNext", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-prog-"));
  const runDir = path.join(tmp, "run-1");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "context.json"), JSON.stringify({ events: [{ id: "evt-1" }] }), "utf8");

  const sent: Array<{ reqId: string; stream: StreamPayload }> = [];
  const ac = new AbortController();
  const tracker = createProgressTracker({
    runsDir: tmp,
    scanIntervalMs: 30,
    throttleMs: 120,
    matchTimeoutMs: 2000,
    resultGraceMs: 2000,
    maxStreamMs: 5000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-1",
  });

  try {
    await tracker.start({ reqId: "req-1", eventId: "evt-1", emit: async () => {} });
    await waitFor(() => sent.length >= 1, "initial ACK");
    assert.deepEqual(sent[0], { reqId: "req-1", stream: { id: "sid-1", finish: false, content: ACK_TEXT } });

    const logFile = path.join(runDir, "stdout-1.log");
    await writeFile(logFile, [
      JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "a.ts" } } } }),
      // Consecutive duplicate should be deduplicated.
      JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "grep_search" } }),
      // Malformed line ignored.
      "{not-json",
      // Distinct step within throttle window -> batched into same trailing flush.
      JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "mcp_pg-prod_query" } }),
    ].join("\n") + "\n", "utf8");

    await waitFor(() => sent.length >= 2, "throttled progress update");
    assert.equal(sent[1].reqId, "req-1");
    assert.equal(sent[1].stream.id, "sid-1");
    assert.equal(sent[1].stream.finish, false);
    const lines = sent[1].stream.content.split("\n");
    assert.deepEqual(lines, ["正在处理…", "- 正在查代码/资料…", "- 正在查库…"]);

    const closed = await tracker.tryFinishNext("最终回复内容");
    assert.equal(closed, true);
    assert.equal(tracker.activeCount, 0);
    const last = sent[sent.length - 1];
    assert.deepEqual(last, { reqId: "req-1", stream: { id: "sid-1", finish: true, content: "最终回复内容" } });
  } finally {
    ac.abort();
  }
});

test("progress tracker handles missing runsDir gracefully, emit errors, result grace, and timeout", async () => {
  const sent: Array<{ reqId: string; stream: StreamPayload }> = [];
  const ac = new AbortController();

  // Missing runsDir + emit failure closes bubble immediately.
  const t1 = createProgressTracker({
    runsDir: path.join(os.tmpdir(), "does-not-exist-wecom-runs"),
    scanIntervalMs: 30,
    matchTimeoutMs: 100,
    maxStreamMs: 2000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-err",
  });
  await t1.start({ reqId: "r-err", eventId: "e-err", emit: async () => { throw new Error("boom"); } });
  await waitFor(() => sent.some((s) => s.stream.id === "sid-err" && s.stream.finish), "emit error close");
  assert.match(sent.find((s) => s.stream.id === "sid-err" && s.stream.finish)!.stream.content, /boom/);
  assert.equal(t1.activeCount, 0);

  // Result grace period closes with ERROR_TEXT when no notice arrives.
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-grace-"));
  const runDir = path.join(tmp, "run-err");
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, "context.json"), JSON.stringify({ events: [{ id: "e-res" }] }), "utf8");
  await writeFile(path.join(runDir, "stdout-1.log"), JSON.stringify({ event: "result", status: "ERROR" }) + "\n", "utf8");
  const t2 = createProgressTracker({
    runsDir: tmp,
    scanIntervalMs: 20,
    resultGraceMs: 80,
    maxStreamMs: 2000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-res",
  });
  await t2.start({ reqId: "r-res", eventId: "e-res", emit: async () => {} });
  await waitFor(() => sent.some((s) => s.stream.id === "sid-res" && s.stream.finish), "result error close");
  assert.equal(sent.find((s) => s.stream.id === "sid-res" && s.stream.finish)!.stream.content, ERROR_TEXT);

  // Normal result grace period closes with DONE_TEXT.
  const runOk = path.join(tmp, "run-ok");
  await mkdir(runOk, { recursive: true });
  await writeFile(path.join(runOk, "context.json"), JSON.stringify({ events: [{ id: "e-ok" }] }), "utf8");
  await writeFile(path.join(runOk, "stdout-1.log"), JSON.stringify({ event: "result", status: "OK" }) + "\n", "utf8");
  const t3 = createProgressTracker({
    runsDir: tmp,
    scanIntervalMs: 20,
    resultGraceMs: 80,
    maxStreamMs: 2000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-ok",
  });
  await t3.start({ reqId: "r-ok", eventId: "e-ok", emit: async () => {} });
  await waitFor(() => sent.some((s) => s.stream.id === "sid-ok" && s.stream.finish), "result ok close");
  assert.equal(sent.find((s) => s.stream.id === "sid-ok" && s.stream.finish)!.stream.content, DONE_TEXT);

  // Timeout closes bubble and returns false from tryFinishNext.
  const t4 = createProgressTracker({
    runsDir: path.join(os.tmpdir(), "missing-timeout-dir"),
    scanIntervalMs: 20,
    matchTimeoutMs: 500,
    maxStreamMs: 80,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-to",
  });
  await t4.start({ reqId: "r-to", eventId: "e-to", emit: async () => {} });
  await waitFor(() => sent.some((s) => s.stream.id === "sid-to" && s.stream.finish), "timeout close");
  assert.equal(sent.find((s) => s.stream.id === "sid-to" && s.stream.finish)!.stream.content, TIMEOUT_TEXT);
  assert.equal(await t4.tryFinishNext("late reply"), false);

  ac.abort();
});

test("progress tracker does not let an earlier notice steal an unmatched queued stream", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-race-"));
  const sent: Array<{ reqId: string; stream: StreamPayload }> = [];
  const ac = new AbortController();
  const tracker = createProgressTracker({
    runsDir: tmp,
    scanIntervalMs: 25,
    throttleMs: 50,
    matchTimeoutMs: 2000,
    maxStreamMs: 5000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-queued",
  });

  try {
    await tracker.start({ reqId: "req-q", eventId: "evt-queued", emit: async () => {} });
    await waitFor(() => sent.length === 1, "ACK for queued message");

    // Earlier lead.report notice arrives before evt-queued has its context.json -> must NOT steal the bubble.
    assert.equal(await tracker.tryFinishNext("前序 lead.report 通知"), false);
    assert.equal(tracker.activeCount, 1);
    assert.equal(sent.some((s) => s.stream.finish), false);

    // Now the queued message's run starts and writes context.json + stdout-1.log.
    const runDir = path.join(tmp, "run-queued");
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "context.json"), JSON.stringify({ events: [{ id: "evt-queued" }] }), "utf8");
    await writeFile(
      path.join(runDir, "stdout-1.log"),
      JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file" } }) + "\n",
      "utf8",
    );
    await waitFor(() => sent.some((s) => s.stream.content.includes("正在查代码/资料…")), "queued run matched");

    // Subsequent notice belongs to evt-queued -> closes the bubble normally.
    assert.equal(await tracker.tryFinishNext("真正的回复"), true);
    assert.equal(tracker.activeCount, 0);
    assert.deepEqual(sent[sent.length - 1], {
      reqId: "req-q",
      stream: { id: "sid-queued", finish: true, content: "真正的回复" },
    });

    // When runsDir does not exist, unmatchedFallback allows immediate closing without waiting 15s.
    const tNoDir = createProgressTracker({
      runsDir: path.join(os.tmpdir(), "no-such-runs-dir-xyz"),
      scanIntervalMs: 25,
      matchTimeoutMs: 15_000,
      maxStreamMs: 5000,
      respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
      signal: ac.signal,
      makeStreamId: () => "sid-nodir",
    });
    await tNoDir.start({ reqId: "req-nd", eventId: "evt-nd", emit: async () => {} });
    assert.equal(await tNoDir.tryFinishNext("无目录直接收口"), true);
    assert.equal(tNoDir.activeCount, 0);
  } finally {
    ac.abort();
  }
});

test("progress tracker slows polling past matchTimeoutMs without falling back, and switches to stdout-2.log retry", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "wecom-retry-"));
  const sent: Array<{ reqId: string; stream: StreamPayload }> = [];
  const ac = new AbortController();

  // Create a stale run directory well outside lookbackMs so findRunDir skips it.
  const staleDir = path.join(tmp, "run-stale");
  await mkdir(staleDir, { recursive: true });
  const oldTime = new Date(Date.now() - 60_000);
  await utimes(staleDir, oldTime, oldTime);

  const tracker = createProgressTracker({
    runsDir: tmp,
    scanIntervalMs: 25,
    slowScanIntervalMs: 60,
    matchTimeoutMs: 60,
    throttleMs: 20,
    resultGraceMs: 180,
    maxStreamMs: 5000,
    respond: async (reqId, stream) => { sent.push({ reqId, stream }); },
    signal: ac.signal,
    makeStreamId: () => "sid-slow",
  });

  try {
    await tracker.start({ reqId: "req-slow", eventId: "evt-slow", emit: async () => {} });
    await waitFor(() => sent.length === 1, "initial ACK");

    // Wait well past matchTimeoutMs (60ms): must NOT flip unmatchedFallback or stop polling.
    await sleep(160);
    assert.equal(await tracker.tryFinishNext("太早的 lead.report"), false);
    assert.equal(tracker.activeCount, 1);

    // Run finally starts and emits result=ERROR in stdout-1.log.
    const runDir = path.join(tmp, "run-slow");
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, "context.json"), JSON.stringify({ events: [{ id: "evt-slow" }] }), "utf8");
    await writeFile(path.join(runDir, "stdout-1.log"), JSON.stringify({ event: "result", status: "ERROR" }) + "\n", "utf8");
    await sleep(80);

    // Before resultGraceMs (180ms) expires, retry stdout-2.log starts -> cancels graceTimer and resumes tailing.
    await writeFile(
      path.join(runDir, "stdout-2.log"),
      JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "mcp_pg-prod_query" } }) + "\n",
      "utf8",
    );
    await waitFor(() => sent.some((s) => s.stream.content.includes("正在查库…")), "retry stdout-2.log picked up");
    await sleep(150);
    // Must not have closed prematurely with ERROR_TEXT from stdout-1.log.
    assert.equal(sent.some((s) => s.stream.finish), false);

    assert.equal(await tracker.tryFinishNext("重试后成功回复"), true);
    assert.deepEqual(sent[sent.length - 1], {
      reqId: "req-slow",
      stream: { id: "sid-slow", finish: true, content: "重试后成功回复" },
    });
  } finally {
    ac.abort();
  }
});
