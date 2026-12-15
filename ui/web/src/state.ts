import type { AnalyzerEvent, ApEvent, LinkEvent } from "../../bridge/src/contract.ts";
import type { RunState, ServerMsg } from "../../bridge/src/protocol.ts";
import { formatEvent } from "./format.ts";

const MAX_LINES = 500;

export type UiState = {
  conn: "connecting" | "open" | "closed";
  mode: "replay" | "live" | null;
  showNames: boolean;
  version: string | null;
  link: LinkEvent | null; // with the connected AP's signal when it has none
  own: ApEvent | null; // the connected AP, as the last scan saw it
  cycle: number | null;
  lines: string[];
  first: number; // the event number of lines[0]
  skipped: number;
  causes: { what: string; count: number }[];
  refused: string | null;
  run: RunState;
  error: string | null; // why the last run ended
  pi: { online: boolean; latencyMs: number | null; version: string | null } | null; // live mode only
};

export const initialState: UiState = {
  conn: "connecting",
  mode: null,
  showNames: false,
  version: null,
  link: null,
  own: null,
  cycle: null,
  lines: [],
  first: 0,
  skipped: 0,
  causes: [],
  refused: null,
  run: "idle",
  error: null,
  pi: null,
};

/** The stream's own version, else the one the check found before it started. */
export const analyzerVersion = (s: UiState): string | null => s.version ?? s.pi?.version ?? null;

// The Pi's driver reports no signal on the link, only on the AP's scan entry.
function withSignal(link: LinkEvent, own: ApEvent | null): LinkEvent {
  if (!link.connected || link.rssi !== null || own?.cycle !== link.cycle) return link;
  return { ...link, rssi: own.dbm };
}

function withEvent(s: UiState, e: AnalyzerEvent): UiState {
  const lines = [...s.lines, formatEvent(e)];
  const over = Math.max(0, lines.length - MAX_LINES);
  return {
    ...s,
    version: e.type === "start" ? e.version : s.version,
    link: e.type === "link" ? withSignal(e, s.own) : s.link,
    own: e.type === "ap" && e.own ? e : s.own,
    cycle: "cycle" in e ? e.cycle : s.cycle, // any event, as a scan can be lost
    lines: lines.slice(over),
    first: s.first + over,
  };
}

export function reduce(s: UiState, a: ServerMsg | { t: "conn"; conn: UiState["conn"] }): UiState {
  switch (a.t) {
    case "conn": return { ...s, conn: a.conn };
    // The bridge resends its backlog, skipped total and refusal after a hello.
    // Only now is the page connected: until the hello, the state is the old one.
    case "hello":
      return { ...initialState, conn: "open", mode: a.mode, showNames: a.showNames, first: a.first, run: a.run, error: a.error };
    case "event": return withEvent(s, a.e);
    case "skipped": return { ...s, skipped: a.count, causes: a.causes };
    case "run": return { ...s, run: a.run, error: a.error };
    case "pi": return { ...s, pi: { online: a.online, latencyMs: a.latencyMs, version: a.version } };
    case "refused": return { ...s, refused: a.message };
  }
}
