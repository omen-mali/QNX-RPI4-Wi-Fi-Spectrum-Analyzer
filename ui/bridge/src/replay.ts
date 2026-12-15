import { parseLine } from "./contract.ts";
import type { Source } from "./source.ts";

const DEFAULT_PERIOD_MS = 10_000; // the analyzer's default -p
export const MAX_PERIOD_MS = 600_000;

// Lines without a valid cycle join the next cycle, or the last one at the end.
// The period is the first valid start's before any refused line, where the
// bridge stops.
function parseCapture(lines: string[]) {
  const groups: string[][] = [];
  let cur: string[] = [];
  let curCycle: number | undefined;
  let pending: string[] = [];
  let period: number | undefined;
  let refused = false;
  let events = false;
  for (const line of lines) {
    const r = parseLine(line);
    if (r.kind === "refuse") refused = true;
    if (r.kind === "event") events = true;
    if (r.kind === "event" && r.event.type === "start" && period === undefined && !refused) {
      const ms = r.event.period_ms;
      if (ms >= 1 && ms <= MAX_PERIOD_MS) period = ms;
    }
    const cycle = r.kind === "event" && "cycle" in r.event ? r.event.cycle : undefined;
    if (cycle === undefined) {
      pending.push(line);
      continue;
    }
    if (cur.length > 0 && cycle !== curCycle) {
      groups.push(cur);
      cur = [];
    }
    for (const p of pending) cur.push(p);
    cur.push(line);
    pending = [];
    curCycle = cycle;
  }
  for (const p of pending) cur.push(p);
  if (cur.length > 0) groups.push(cur);
  return { groups, period, events, refused };
}

export function captureLines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => l !== "");
}

/** Plays a capture one cycle per period. name is how an error calls it. */
export function replaySource(lines: string[], name: string, opts: { periodMs?: number; loop: boolean }): Source {
  const { groups, period: capture, events, refused } = parseCapture(lines);
  const period = opts.periodMs ?? capture ?? DEFAULT_PERIOD_MS;
  // A refusal says more than this would.
  const unread = events || refused ? null : `no events this UI reads in ${name}`;
  return (on) => {
    let i = 0;
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const end = (error: string | null) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      on.end(error);
    };
    const tick = () => {
      for (const line of groups[i] ?? []) {
        on.line(line);
        if (ended) return;
      }
      i++;
      if (i >= groups.length) {
        if (!opts.loop || !events) return end(unread);
        i = 0;
      }
      timer = setTimeout(tick, period);
    };
    timer = setTimeout(() => {
      on.running();
      if (!ended) tick();
    }, 0);
    return { stop: async () => end(null), abort: end };
  };
}
