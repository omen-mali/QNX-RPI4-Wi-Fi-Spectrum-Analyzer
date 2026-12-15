// The analyzer's -j events, as docs/JSON-OUTPUT.md in RPI4-Wi-Fi-Spectrum-Analyzer
// defines them (pinned in fixtures/jsonl/SOURCE).

export const SCHEMA = 1;

type KindType = { int: number; num: number; str: string; bool: boolean; band: "2.4" | "5" };
export type Kind = keyof KindType;
// "added": a key that came after other output of the same schema. It is null when
// an older analyzer leaves it out.
export type KeySpec = readonly [name: string, kind: Kind, mark?: true | "added"];

// Keys in contract order after "schema" and "type". true marks a nullable one.
export const KEYS = {
  start: [["version", "str"], ["iface", "str"], ["country", "str"], ["radio_country", "str", true],
    ["period_ms", "int"], ["wake_tolerance_ns", "int"]],
  scan: [["cycle", "int"], ["mono_ms", "int"], ["scan_ms", "int"], ["ap_count", "int"], ["truncated", "bool"]],
  ap: [["cycle", "int"], ["bssid", "str"], ["ssid", "str"], ["freq", "int"], ["ch", "int"], ["band", "band"],
    ["dbm", "int"], ["own", "bool"], ["same_radio", "bool"], ["same_router", "bool", "added"]],
  link: [["cycle", "int"], ["connected", "bool"], ["wpa_state", "str"], ["bssid", "str", true],
    ["ssid", "str", true], ["freq", "int", true], ["rssi", "int", true], ["linkspeed", "int", true]],
  channel: [["cycle", "int"], ["ch", "int"], ["freq", "int"], ["band", "band"], ["aps", "int"],
    ["avg_dbm", "int", true], ["max_dbm", "int", true], ["score", "num"]],
  analysis: [["cycle", "int"], ["best_24_ch", "int", true], ["best_24_score", "num", true],
    ["best_5_ch", "int", true], ["best_5_score", "num", true], ["excluded_bssid", "str", true],
    ["excluded_aps", "int"]],
  scan_failed: [["cycle", "int"], ["reason", "str"]],
  overrun: [["skipped", "int"], ["total", "int"]],
  dropped: [["count", "int"]],
  shutdown: [["exit_code", "int"]],
} as const satisfies Record<string, readonly KeySpec[]>;

type Keys = typeof KEYS;
export type EventType = keyof Keys;
type EventOf<T extends EventType> = { schema: 1; type: T } & {
  -readonly [S in Keys[T][number] as S[0]]: S extends readonly [string, infer K extends Kind, true | "added"]
    ? KindType[K] | null
    : KindType[S[1]];
};

export type StartEvent = EventOf<"start">;
export type ScanEvent = EventOf<"scan">;
export type ApEvent = EventOf<"ap">;
export type LinkEvent = EventOf<"link">;
export type ChannelEvent = EventOf<"channel">;
export type AnalysisEvent = EventOf<"analysis">;
export type ScanFailedEvent = EventOf<"scan_failed">;
export type OverrunEvent = EventOf<"overrun">;
export type DroppedEvent = EventOf<"dropped">;
export type ShutdownEvent = EventOf<"shutdown">;
export type AnalyzerEvent = { [T in EventType]: EventOf<T> }[EventType];

export type ParseResult =
  | { kind: "event"; event: AnalyzerEvent }
  | { kind: "skip"; what: string } // why, without quoting the line, which can hold a MAC
  | { kind: "refuse"; message: string };

function fits(v: unknown, kind: Kind): boolean {
  switch (kind) {
    case "int": return Number.isSafeInteger(v);
    case "num": return typeof v === "number" && Number.isFinite(v);
    case "str": return typeof v === "string";
    case "bool": return typeof v === "boolean";
    case "band": return v === "2.4" || v === "5";
  }
}

function isEventType(t: unknown): t is EventType {
  return typeof t === "string" && Object.hasOwn(KEYS, t);
}

export function parseLine(line: string): ParseResult {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return { kind: "skip", what: "not JSON" };
  }
  const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (Number.isSafeInteger(obj.schema) && obj.schema !== SCHEMA) {
    return {
      kind: "refuse",
      message: `Unsupported analyzer output: schema ${String(obj.schema)} (this UI reads schema ${SCHEMA}). ` +
        "Update rpi4-wsa-ui or pin the analyzer to a matching release.",
    };
  }
  const { type } = obj;
  if (!isEventType(type)) return { kind: "skip", what: "unknown event type" };
  const bad = (key: string): ParseResult => ({
    kind: "skip",
    what: `${type}: ${key} ${obj[key] === undefined ? "is missing" : "has the wrong type"}`,
  });
  if (obj.schema !== SCHEMA) return bad("schema");

  const out: Record<string, unknown> = { schema: SCHEMA, type };
  for (const [name, kind, mark] of KEYS[type] as readonly KeySpec[]) {
    const v = obj[name];
    if (fits(v, kind) || (v === null && mark === true)) out[name] = v;
    else if (v === undefined && mark === "added") out[name] = null;
    else return bad(name);
  }
  return { kind: "event", event: out as AnalyzerEvent };
}
