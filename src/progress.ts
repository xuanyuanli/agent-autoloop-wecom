// Real-time streaming progress bubble for WeCom free-chat messages.
// Sends an instant `aibot_respond_msg` stream ACK, tails the matching worker run's
// `stdout-1.log` (agy stream-json), pushes throttled human-readable status updates
// into the same bubble, and safely closes on deliver / result / emit-error / timeout.
// Zero dependency; erasable TypeScript syntax only.
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

export const STREAM_MAX_MS = 180_000;
export const ACK_TEXT = "收到，正在处理…";
export const PROGRESS_HEAD = "正在处理…";
export const HANDOFF_TEXT = "已处理，请查看下方回复。";
export const TIMEOUT_TEXT = "任务耗时较长，完成后会主动推送给你。";
export const DONE_TEXT = "处理完成";
export const ERROR_TEXT = "处理出错，请稍后重试或查看日志";

export type StreamPayload = { id: string; finish: boolean; content: string };

export type StreamEvent =
  | { kind: "status"; label: string }
  | { kind: "result"; isError: boolean };

export type ProgressOptions = {
  runsDir: string;
  enabled?: boolean;
  maxStreamMs?: number;
  scanIntervalMs?: number;
  slowScanIntervalMs?: number;
  matchTimeoutMs?: number;
  throttleMs?: number;
  resultGraceMs?: number;
  maxLines?: number;
  lookbackMs?: number;
  respond: (reqId: string, stream: StreamPayload) => Promise<unknown>;
  log?: (line: string) => void;
  signal: AbortSignal;
  now?: () => number;
  makeStreamId?: () => string;
};

type StreamEntry = {
  reqId: string;
  eventId: string;
  streamId: string;
  startAt: number;
  deadlineAt: number;
  closed: boolean;
  matched: boolean;
  unmatchedFallback: boolean;
  steps: string[];
  lastFlushAt: number;
  dirty: boolean;
  chain: Promise<void>;
  pollTimer: ReturnType<typeof setTimeout> | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
};

const EDIT_TOOLS = [
  "edit_file",
  "write_file",
  "apply_edits",
  "replace_file_content",
  "multi_replace_file_content",
];

const READ_TOOLS = [
  "read_file",
  "view_file",
  "list_dir",
  "find_by_name",
  "grep_search",
  "batch_search",
  "quick_outline",
  "read_slices",
];

const CMD_TOOLS = ["run_command", "run_checks", "run_bash"];
const WEB_TOOLS = ["search_web", "read_url_content"];

const DB_KEYWORDS = ["pg-prod", "query", "sql"];
const PARAM_ID_KEYS = ["ServerName", "serverName", "server_name", "ToolName", "toolName", "tool_name"];
const PATH_KEYS = ["Path", "path", "TargetFile", "target_file", "FilePath", "file_path", "AbsolutePath", "absolute_path"];

const hasAny = (value: string, needles: readonly string[]) => {
  const lower = value.toLowerCase();
  return needles.some((needle) => lower.includes(needle));
};

function collectPaths(parameters: unknown): string[] {
  if (!parameters || typeof parameters !== "object") return [];
  const p = parameters as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of PATH_KEYS) {
    if (typeof p[key] === "string") paths.push(p[key]);
  }
  if (Array.isArray(p.edits)) {
    for (const item of p.edits) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      for (const key of PATH_KEYS) {
        if (typeof rec[key] === "string") paths.push(rec[key]);
      }
    }
  }
  return paths;
}

function isDbCall(toolName: string, parameters: unknown): boolean {
  if (hasAny(toolName, DB_KEYWORDS)) return true;
  if (!parameters || typeof parameters !== "object") return false;
  const p = parameters as Record<string, unknown>;
  for (const key of PARAM_ID_KEYS) {
    if (typeof p[key] === "string" && hasAny(p[key], DB_KEYWORDS)) return true;
  }
  return false;
}

/** Map an agy tool call into a short human-readable status line. */
export function mapToolStatus(toolName: string, parameters?: unknown): string {
  if (isDbCall(toolName, parameters)) return "正在查库…";
  if (hasAny(toolName, EDIT_TOOLS)) {
    const paths = collectPaths(parameters).map((item) => item.toLowerCase());
    if (paths.some((p) => p.includes("pending-backlog.md") || p.includes("cto-memory.md"))) {
      return "正在更新待办/记忆…";
    }
    if (paths.some((p) => p.includes("inspection-"))) {
      return "正在写入巡检报告…";
    }
    return "正在处理文件…";
  }
  if (hasAny(toolName, READ_TOOLS)) return "正在查代码/资料…";
  if (hasAny(toolName, CMD_TOOLS)) return "正在执行命令…";
  if (hasAny(toolName, WEB_TOOLS)) return "正在联网检索…";
  if (hasAny(toolName, ["invoke_subagent"])) return "正在委派子任务…";
  return "正在调用工具…";
}

/** Parse one complete JSONL line from agy `stream-json` stdout. */
export function parseStreamLine(line: string, tailRef?: { text: string }): StreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: any;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  if (obj.event === "result") {
    const status = typeof obj.status === "string"
      ? obj.status
      : typeof obj.result?.status === "string"
        ? obj.result.status
        : "";
    return { kind: "result", isError: status.toUpperCase() === "ERROR" || obj.is_error === true };
  }

  if (obj.event === "step_update") {
    const su = obj.step_update;
    if (!su || typeof su !== "object") return null;
    if (su.step_type === "tool" && su.state === "ACTIVE") {
      const toolName = typeof su.tool_name === "string" ? su.tool_name : "";
      return { kind: "status", label: mapToolStatus(toolName, su.tool_info?.parameters) };
    }
    if (su.step_type === "agent_response" && typeof su.text_delta === "string") {
      const prev = tailRef?.text ?? "";
      const combined = prev + su.text_delta;
      if (combined.includes("task.engineer") || combined.includes("```agent-autoloop")) {
        if (tailRef) tailRef.text = "";
        return { kind: "status", label: "正在派单/整理回复…" };
      }
      if (tailRef) tailRef.text = combined.slice(-64);
    }
  }
  return null;
}

/** Format the full compact content of an in-progress stream bubble. */
export function formatProgressContent(steps: readonly string[], maxLines = 5): string {
  const recent = steps.slice(-maxLines);
  if (!recent.length) return PROGRESS_HEAD;
  return `${PROGRESS_HEAD}\n${recent.map((step) => `- ${step}`).join("\n")}`;
}

/** Read only newline-terminated lines from `offset` onward so partial JSONL lines stay buffered. */
export async function readNewCompleteLines(
  filePath: string,
  offset: number,
): Promise<{ lines: string[]; offset: number }> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return { lines: [], offset };
  }
  const base = info.size < offset ? 0 : offset;
  const remaining = info.size - base;
  if (remaining <= 0) return { lines: [], offset: base };

  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(remaining);
    const { bytesRead } = await fh.read(buf, 0, remaining, base);
    if (bytesRead <= 0) return { lines: [], offset: base };
    const chunk = buf.subarray(0, bytesRead);
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < 0) return { lines: [], offset: base };
    const text = chunk.subarray(0, lastNl).toString("utf8");
    const lines = text.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);
    return { lines, offset: base + lastNl + 1 };
  } finally {
    await fh.close();
  }
}

const defaultStreamId = () => `stream_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

export function createProgressTracker(opts: ProgressOptions) {
  const enabled = opts.enabled !== false;
  const maxStreamMs = opts.maxStreamMs ?? STREAM_MAX_MS;
  const scanIntervalMs = opts.scanIntervalMs ?? 250;
  const slowScanIntervalMs = opts.slowScanIntervalMs ?? 1_000;
  const matchTimeoutMs = opts.matchTimeoutMs ?? 15_000;
  const throttleMs = opts.throttleMs ?? 1_000;
  const resultGraceMs = opts.resultGraceMs ?? 20_000;
  const maxLines = opts.maxLines ?? 5;
  const lookbackMs = opts.lookbackMs ?? 5_000;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const makeStreamId = opts.makeStreamId ?? defaultStreamId;
  const { runsDir, respond, signal } = opts;

  const active: StreamEntry[] = [];

  function clearTimers(entry: StreamEntry) {
    if (entry.pollTimer) { clearTimeout(entry.pollTimer); entry.pollTimer = null; }
    if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
    if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
    if (entry.maxTimer) { clearTimeout(entry.maxTimer); entry.maxTimer = null; }
  }

  function closeAll() {
    while (active.length) {
      const entry = active.pop()!;
      entry.closed = true;
      clearTimers(entry);
    }
  }

  if (signal.aborted) {
    closeAll();
  } else {
    signal.addEventListener("abort", closeAll, { once: true });
  }

  function closeEntry(entry: StreamEntry, content: string): Promise<boolean> {
    if (entry.closed) return Promise.resolve(false);
    entry.closed = true;
    clearTimers(entry);
    const idx = active.indexOf(entry);
    if (idx >= 0) active.splice(idx, 1);
    const safeContent = content.trim() || DONE_TEXT;
    const result = entry.chain.then(async () => {
      if (signal.aborted) return false;
      try {
        await respond(entry.reqId, { id: entry.streamId, finish: true, content: safeContent });
        return true;
      } catch (error) {
        log(`流式气泡收口失败（${entry.streamId}）：${error instanceof Error ? error.message : error}`);
        return false;
      }
    });
    entry.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  function flushProgress(entry: StreamEntry) {
    if (entry.closed || signal.aborted) return;
    entry.dirty = false;
    entry.lastFlushAt = now();
    const content = formatProgressContent(entry.steps, maxLines);
    entry.chain = entry.chain.then(async () => {
      if (entry.closed || signal.aborted) return;
      try {
        await respond(entry.reqId, { id: entry.streamId, finish: false, content });
      } catch (error) {
        log(`流式进度刷新失败（${entry.streamId}）：${error instanceof Error ? error.message : error}`);
      }
    });
  }

  function pushStatuses(entry: StreamEntry, labels: readonly string[]) {
    if (entry.closed || signal.aborted || !labels.length) return;
    let added = false;
    for (const label of labels) {
      if (entry.steps[entry.steps.length - 1] === label) continue;
      entry.steps.push(label);
      added = true;
    }
    if (!added) return;
    if (entry.steps.length > maxLines) entry.steps.splice(0, entry.steps.length - maxLines);

    const elapsed = now() - entry.lastFlushAt;
    if (elapsed >= throttleMs) {
      if (entry.flushTimer) { clearTimeout(entry.flushTimer); entry.flushTimer = null; }
      flushProgress(entry);
    } else {
      entry.dirty = true;
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(() => {
          entry.flushTimer = null;
          if (entry.dirty) flushProgress(entry);
        }, Math.max(0, throttleMs - elapsed));
        entry.flushTimer.unref?.();
      }
    }
  }

  async function runsDirExists(): Promise<boolean> {
    try {
      const info = await stat(runsDir);
      return info.isDirectory();
    } catch {
      return false;
    }
  }

  async function findRunDir(eventId: string, startAt: number, checked: Set<string>): Promise<string | null> {
    let entries;
    try {
      entries = await readdir(runsDir, { withFileTypes: true });
    } catch {
      return null;
    }
    const candidates: Array<{ dir: string; mtimeMs: number }> = [];
    for (const item of entries) {
      if (!item.isDirectory()) continue;
      const dir = path.join(runsDir, item.name);
      if (checked.has(dir)) continue;
      try {
        const info = await stat(dir);
        if (info.mtimeMs >= startAt - lookbackMs) candidates.push({ dir, mtimeMs: info.mtimeMs });
        else checked.add(dir);
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { dir } of candidates) {
      try {
        const raw = await readFile(path.join(dir, "context.json"), "utf8");
        const parsed = JSON.parse(raw) as { events?: Array<{ id?: unknown }> };
        if (Array.isArray(parsed.events) && parsed.events.some((e) => e?.id === eventId)) {
          return dir;
        }
        checked.add(dir);
      } catch {
        // context.json may not be written yet; retry next tick.
      }
    }
    return null;
  }

  async function findLatestStdoutLog(dir: string): Promise<{ num: number; file: string } | null> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    let bestNum = 0;
    let bestFile = "";
    for (const item of entries) {
      if (!item.isFile()) continue;
      const m = /^stdout-(\d+)\.log$/.exec(item.name);
      if (!m) continue;
      const num = Number(m[1]);
      if (num > bestNum) {
        bestNum = num;
        bestFile = path.join(dir, item.name);
      }
    }
    return bestNum > 0 ? { num: bestNum, file: bestFile } : null;
  }

  function schedulePoll(entry: StreamEntry, delayMs: number, fn: () => void) {
    if (entry.closed || signal.aborted) return;
    entry.pollTimer = setTimeout(fn, delayMs);
    entry.pollTimer.unref?.();
  }

  function startTail(entry: StreamEntry) {
    const checked = new Set<string>();
    const tailRef = { text: "" };
    let matchedDir: string | null = null;
    let currentLogNum = 0;
    let currentLogPath: string | null = null;
    let offset = 0;
    let resultSeen = false;

    const tick = async () => {
      if (entry.closed || signal.aborted) return;
      if (!matchedDir) {
        const found = await findRunDir(entry.eventId, entry.startAt, checked);
        if (entry.closed || signal.aborted) return;
        if (!found) {
          // Keep polling at a lower cadence past matchTimeoutMs so long preceding single-lane
          // runs still get matched once this message starts, without falling back prematurely.
          const delay = now() - entry.startAt >= matchTimeoutMs ? slowScanIntervalMs : scanIntervalMs;
          schedulePoll(entry, delay, () => void tick().catch((e) => log(`进度目录扫描出错：${e instanceof Error ? e.message : e}`)));
          return;
        }
        matchedDir = found;
        entry.matched = true;
      }

      const latest = await findLatestStdoutLog(matchedDir);
      if (entry.closed || signal.aborted) return;
      if (latest && latest.num > currentLogNum) {
        if (entry.graceTimer) { clearTimeout(entry.graceTimer); entry.graceTimer = null; }
        currentLogNum = latest.num;
        currentLogPath = latest.file;
        offset = 0;
        resultSeen = false;
        tailRef.text = "";
      }

      if (currentLogPath && !resultSeen) {
        const { lines, offset: nextOffset } = await readNewCompleteLines(currentLogPath, offset);
        if (entry.closed || signal.aborted) return;
        offset = nextOffset;
        const batchStatuses: string[] = [];
        let resultEvent: { isError: boolean } | null = null;
        for (const line of lines) {
          const ev = parseStreamLine(line, tailRef);
          if (!ev) continue;
          if (ev.kind === "status") batchStatuses.push(ev.label);
          else if (ev.kind === "result") resultEvent = { isError: ev.isError };
        }
        pushStatuses(entry, batchStatuses);
        if (resultEvent && !resultSeen) {
          resultSeen = true;
          const fallback = resultEvent.isError ? ERROR_TEXT : DONE_TEXT;
          entry.graceTimer = setTimeout(() => {
            entry.graceTimer = null;
            void closeEntry(entry, fallback);
          }, resultGraceMs);
          entry.graceTimer.unref?.();
        }
      }

      // Keep polling even after resultSeen so a retry stdout-<N+1>.log cancels graceTimer.
      schedulePoll(entry, scanIntervalMs, () => void tick().catch((e) => log(`进度日志读取出错：${e instanceof Error ? e.message : e}`)));
    };

    schedulePoll(entry, scanIntervalMs, () => void tick().catch((e) => log(`进度跟踪出错：${e instanceof Error ? e.message : e}`)));
  }

  /** Start streaming for one free-chat message without blocking the caller. */
  function start(args: { reqId: string; eventId: string; emit: () => Promise<unknown> }): Promise<void> {
    if (!enabled || signal.aborted) {
      return Promise.resolve().then(args.emit).then(() => undefined);
    }
    const startAt = now();
    const entry: StreamEntry = {
      reqId: args.reqId,
      eventId: args.eventId,
      streamId: makeStreamId(),
      startAt,
      deadlineAt: startAt + maxStreamMs,
      closed: false,
      matched: false,
      unmatchedFallback: false,
      steps: [],
      lastFlushAt: startAt,
      dirty: false,
      chain: Promise.resolve(),
      pollTimer: null,
      flushTimer: null,
      graceTimer: null,
      maxTimer: null,
    };
    active.push(entry);

    entry.maxTimer = setTimeout(() => {
      entry.maxTimer = null;
      void closeEntry(entry, TIMEOUT_TEXT);
    }, maxStreamMs);
    entry.maxTimer.unref?.();

    // Queue instant ACK first so any subsequent update or close strictly follows it.
    entry.chain = entry.chain.then(async () => {
      if (entry.closed || signal.aborted) return;
      try {
        await respond(entry.reqId, { id: entry.streamId, finish: false, content: ACK_TEXT });
      } catch (error) {
        log(`即时 ACK 发送失败（${entry.streamId}）：${error instanceof Error ? error.message : error}`);
      }
    });

    // If runsDir doesn't exist at all, mark fallback immediately so callers don't wait for matchTimeoutMs.
    void runsDirExists().then((exists) => {
      if (!exists && !entry.closed && !entry.matched) entry.unmatchedFallback = true;
    });

    const emitTask = Promise.resolve()
      .then(args.emit)
      .then(
        () => {
          if (!entry.closed && !signal.aborted) startTail(entry);
        },
        async (error) => {
          const message = error instanceof Error ? error.message : String(error);
          log(`对话事件投递失败：${message}`);
          await closeEntry(entry, `处理出错：${message.slice(0, 200)}`);
        },
      );
    emitTask.catch(() => {});
    return emitTask;
  }

  /** Attempt to close the oldest active, non-expired stream with `content`. */
  async function tryFinishNext(content: string): Promise<boolean> {
    if (!enabled || !content.trim()) return false;
    const dirExists = await runsDirExists();
    while (active.length) {
      const entry = active[0];
      if (entry.closed) {
        active.shift();
        continue;
      }
      if (now() >= entry.deadlineAt) {
        void closeEntry(entry, TIMEOUT_TEXT);
        continue;
      }
      if (!dirExists) entry.unmatchedFallback = true;
      if (!entry.matched && !entry.unmatchedFallback) {
        // runsDir exists and this message's run hasn't matched yet (likely queued behind an
        // earlier single-lane run); leave the bubble intact for the reply that owns it.
        return false;
      }
      return closeEntry(entry, content);
    }
    return false;
  }

  return {
    enabled,
    start,
    tryFinishNext,
    get activeCount() {
      return active.length;
    },
    closeAll,
  };
}
