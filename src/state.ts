// Local state for the WeCom channel: which cards are open (so a numeric reply after a restart
// still matches), held media waiting for the next text, and recently seen msgids for dedup.
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import type { OpenCard, SpokenRun } from "./render.ts";
import type { MediaResult } from "./media.ts";

export type Held = MediaResult & { transcript?: string };

export type State = {
  open: OpenCard[];
  pending: Held[];
  spoken: SpokenRun[];
  seen: string[];
};

const empty = (): State => ({ open: [], pending: [], spoken: [], seen: [] });

export function statePath(home?: string) {
  const base = home || process.env.AGENT_AUTOLOOP_HOME || path.join(process.env.USERPROFILE || process.env.HOME || "", ".agent-autoloop");
  return path.join(base, "wecom-state.json");
}

export async function readState(file: string): Promise<State> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<State>;
    return {
      open: Array.isArray(parsed.open) ? parsed.open : [],
      pending: Array.isArray(parsed.pending) ? parsed.pending : [],
      spoken: Array.isArray(parsed.spoken) ? parsed.spoken : [],
      seen: Array.isArray(parsed.seen) ? parsed.seen : [],
    };
  } catch {
    return empty();
  }
}

/** Serialize writes so concurrent updates do not interleave; atomic replace via rename. */
export function createStateWriter(file: string) {
  let chain: Promise<void> = Promise.resolve();
  return function update(change: (fresh: State) => void): Promise<void> {
    const run = chain.then(async () => {
      const fresh = await readState(file);
      change(fresh);
      fresh.seen = fresh.seen.slice(-200);
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(fresh), "utf8");
      await rename(tmp, file);
    });
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
}
