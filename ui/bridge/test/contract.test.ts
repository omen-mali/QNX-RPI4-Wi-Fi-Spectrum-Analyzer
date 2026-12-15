import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, onTestFinished, test } from "vitest";
import { KEYS, SCHEMA, parseLine, type ApEvent, type LinkEvent } from "../src/contract.ts";
import { fixture } from "./fixtures.ts";
import { devProblems, loadSchema, parityProblems, type Schema } from "./schema.ts";

const FIXTURES = [
  "basic-cycle.jsonl",
  "edge-cycle.jsonl",
  "escaped-cycle.jsonl",
  "pi-capture.jsonl",
  "pi-capture-v2.0.0.jsonl",
];

describe("parseLine", () => {
  test.each(FIXTURES)("parses every fixture line: %s", (name) => {
    for (const line of fixture(name)) {
      const r = parseLine(line);
      expect(r.kind, line).toBe("event");
      if (r.kind !== "event") continue;
      // Not compared as text: JSON.stringify writes 95.0 as 95.
      const raw = JSON.parse(line) as Record<string, unknown>;
      expect(r.event).toEqual(raw);
      expect(Object.keys(r.event)).toEqual(Object.keys(raw));
    }
  });

  test("keeps nulls", () => {
    const line = fixture("edge-cycle.jsonl").find((l) => l.includes('"type":"link"'))!;
    const r = parseLine(line);
    expect(r).toMatchObject({
      kind: "event",
      event: { type: "link", freq: null, rssi: null, linkspeed: null },
    });
  });

  test("drops unknown keys", () => {
    const r = parseLine('{"schema":1,"type":"dropped","count":2,"mac":"02:00:00:00:00:09"}');
    expect(r).toEqual({ kind: "event", event: { schema: 1, type: "dropped", count: 2 } });
  });

  test("parses a failed scan", () => {
    const line = '{"schema":1,"type":"scan_failed","cycle":7,"reason":"SCAN not accepted"}';
    expect(parseLine(line)).toEqual({ kind: "event", event: JSON.parse(line) });
  });

  test("a key added later is null from an older analyzer", () => {
    const line = fixture("basic-cycle.jsonl")[1]!;
    const older = line.replace(',"same_router":false', "");
    expect(older).not.toBe(line);
    expect(parseLine(older)).toMatchObject({ kind: "event", event: { type: "ap", same_radio: false, same_router: null } });
    // Only missing counts as older: a wrong value is still a bad line.
    expect(parseLine(line.replace('"same_router":false', '"same_router":null')).kind).toBe("skip");
    expect(parseLine(older.replace(',"same_radio":false', "")).kind).toBe("skip");
  });

  const ap = fixture("basic-cycle.jsonl")[1]!;
  test.each([
    ["not JSON", '{"schema":1,"type":"sc'],
    ["not JSON", ""],
    ["unknown event type", '{"schema":1,"type":"future"}'],
    ["unknown event type", '{"schema":1,"type":"toString"}'],
    ["unknown event type", "[]"],
    ["unknown event type", "null"],
    ["dropped: count is missing", '{"schema":1,"type":"dropped"}'],
    ["ap: dbm is missing", ap.replace('"dbm":-45,', "")],
    ["ap: dbm has the wrong type", ap.replace('"dbm":-45', '"dbm":"-40"')],
    ["ap: ssid has the wrong type", ap.replace(/"ssid":"[^"]*"/, '"ssid":null')],
    ["dropped: schema is missing", '{"type":"dropped","count":1}'],
    ["dropped: schema has the wrong type", '{"schema":"1","type":"dropped","count":1}'],
  ])("says why it skips a line: %s", (what, line) => {
    expect(parseLine(line)).toEqual({ kind: "skip", what });
  });

  test("the reason for a skip never quotes the line", () => {
    const mac = "02:00:00:00:00:09";
    for (const line of [
      `{"schema":1,"type":"${mac}"}`,
      `{"schema":"${mac}","type":"dropped","count":1}`,
      `{"schema":1,"type":"dropped","count":"${mac}"}`,
      `{"schema":1,"type":"${mac}`,
    ]) {
      const r = parseLine(line);
      expect(r.kind).toBe("skip");
      expect(JSON.stringify(r)).not.toContain(mac);
    }
  });

  test("refuses another schema", () => {
    expect(parseLine('{"schema":2,"type":"scan"}')).toEqual({
      kind: "refuse",
      message:
        "Unsupported analyzer output: schema 2 (this UI reads schema 1). " +
        "Update rpi4-wsa-ui or pin the analyzer to a matching release.",
    });
  });

  test("types follow the contract's nullable keys", () => {
    expectTypeOf<LinkEvent["freq"]>().toEqualTypeOf<number | null>();
    expectTypeOf<LinkEvent["wpa_state"]>().toEqualTypeOf<string>();
    expectTypeOf<ApEvent["same_router"]>().toEqualTypeOf<boolean | null>();
    expectTypeOf<ApEvent["band"]>().toEqualTypeOf<"2.4" | "5">();
  });
});

const PINNED = new URL("../../fixtures/jsonl/jsonl.schema.json", import.meta.url);
type Defs = Schema["$defs"];

const edited = (edit: (d: Defs) => void): Schema => {
  const s = loadSchema(PINNED);
  edit(s.$defs);
  return s;
};

const swap = (props: Record<string, object>, a: string, b: string): Record<string, object> => {
  const entries = Object.entries(props);
  const i = entries.findIndex(([k]) => k === a);
  const j = entries.findIndex(([k]) => k === b);
  [entries[i], entries[j]] = [entries[j]!, entries[i]!];
  return Object.fromEntries(entries);
};

describe("schema parity", () => {
  test("matches the pinned schema", () => {
    expect(parityProblems(KEYS, SCHEMA, loadSchema(PINNED))).toEqual([]);
  });

  test.each<[string, (d: Defs) => void]>([
    ["ap.freq", (d) => { d.ap!.properties = swap(d.ap!.properties, "freq", "ch"); }],
    ["link.rssi", (d) => { d.link!.properties.rssi = { type: "integer" }; }],
    ["scan.truncated", (d) => { d.scan!.properties.truncated = { type: "integer" }; }],
    ["channel.score", (d) => { d.channel!.properties.score = { type: "integer" }; }],
    ["ap.band", (d) => { d.ap!.properties.band = { enum: ["2.4", "5", "6"] }; }],
    ["channel.band", (d) => { d.channel!.properties.band = { type: "string" }; }],
    ["ap.same_router removed", (d) => {
      delete d.ap!.properties.same_router;
      d.ap!.required = d.ap!.required.filter((k) => k !== "same_router");
    }],
    ["ap.extra", (d) => { d.ap!.properties.extra = { type: ["integer", "null"] }; }],
    ["start.version", (d) => { d.start!.required = d.start!.required.filter((k) => k !== "version"); }],
    // An "added" key may be missing, but parseLine drops an event whose "added" key is null.
    ["ap.same_router nullable", (d) => { d.ap!.properties.same_router = { type: ["boolean", "null"] }; }],
    // parseLine skips an event that leaves out a key marked true.
    ["link.rssi optional", (d) => { d.link!.required = d.link!.required.filter((k) => k !== "rssi"); }],
    ["ap.type renamed", (d) => { d.ap!.properties.type = { const: "access_point" }; }],
    ["ap.type optional", (d) => { d.ap!.required = d.ap!.required.filter((k) => k !== "type"); }],
    ["ap.schema optional", (d) => { d.ap!.required = d.ap!.required.filter((k) => k !== "schema"); }],
    ["schema mixed", (d) => { d.dropped!.properties.schema = { const: 2 }; }],
    ["ap.schema moved", (d) => {
      const { schema, type, ...rest } = d.ap!.properties;
      d.ap!.properties = { ...rest, schema: schema!, type: type! };
    }],
  ])("catches a change to %s", (label, edit) => {
    const problems = parityProblems(KEYS, SCHEMA, edited(edit));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(label.split(" ")[0]);
  });

  test('an optional key marked "added" passes', () => {
    const optional = edited((d) => {
      d.ap!.required = d.ap!.required.filter((k) => k !== "same_router");
    });
    expect(parityProblems(KEYS, SCHEMA, optional)).toEqual([]);
  });

  test("a numeric-looking key name is reported", () => {
    const problems = parityProblems(KEYS, SCHEMA, edited((d) => {
      d.dropped!.properties["6"] = { type: ["integer", "null"] };
    }));
    expect(problems.some((p) => p.includes("dropped.6") && p.includes("order"))).toBe(true);
  });

  test("a key listed twice in contract.ts is reported", () => {
    const twice = { ...KEYS, dropped: [...KEYS.dropped, KEYS.dropped[0]] } as unknown as typeof KEYS;
    const problems = parityProblems(twice, SCHEMA, loadSchema(PINNED));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("dropped.count");
  });

  test('required keys may be "added"', () => {
    const pinned = loadSchema(PINNED);
    expect(pinned.$defs.ap!.required).toContain("same_router");
    expect(KEYS.ap.find(([k]) => k === "same_router")?.[2]).toBe("added");
    expect(parityProblems(KEYS, SCHEMA, pinned)).toEqual([]);
  });

  test("event types match both ways", () => {
    const hello = { properties: { schema: { const: 1 }, type: { const: "hello" } },
      required: ["schema", "type"] };
    for (const [name, edit] of [
      ["dropped", (d: Defs) => { delete d.dropped; }],
      ["hello", (d: Defs) => { d.hello = hello; }],
    ] as const) {
      const problems = parityProblems(KEYS, SCHEMA, edited(edit));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(name);
    }
  });

  test("schema number matches", () => {
    const problems = parityProblems(KEYS, 2, loadSchema(PINNED));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("schema");
  });
});

describe("dev schema", () => {
  const optionalExtra = (d: Defs) => { d.ap!.properties.extra = { type: ["integer", "null"] }; };
  const hello = (d: Defs) => {
    d.hello = { properties: { schema: { const: 1 }, type: { const: "hello" } }, required: ["schema", "type"] };
  };

  test("the pinned schema has no problems and no news", () => {
    expect(devProblems(KEYS, SCHEMA, loadSchema(PINNED))).toEqual({ problems: [], news: [] });
  });

  test.each<[string, (d: Defs) => void]>([
    ["ap.extra", optionalExtra],
    ["hello", hello],
  ])("a compatible addition is news: %s", (what, edit) => {
    const { problems, news } = devProblems(KEYS, SCHEMA, edited(edit));
    expect(problems).toEqual([]);
    expect(news).toHaveLength(1);
    expect(news[0]).toContain(what);
  });

  const without = (keys: string[], key: string) => keys.filter((k) => k !== key);
  test.each<[string, string, (d: Defs) => void]>([
    ["ap.freq removed", "ap.freq", (d) => {
      delete d.ap!.properties.freq;
      d.ap!.required = without(d.ap!.required, "freq");
    }],
    ["link.rssi retyped", "link.rssi", (d) => { d.link!.properties.rssi = { type: ["string", "null"] }; }],
    ["scan.ap_count nullable", "scan.ap_count", (d) => { d.scan!.properties.ap_count = { type: ["integer", "null"] }; }],
    ["ap.same_router nullable", "ap.same_router", (d) => {
      d.ap!.properties.same_router = { type: ["boolean", "null"] };
    }],
    ["start.version optional", "start.version", (d) => { d.start!.required = without(d.start!.required, "version"); }],
    ["schema 2", "needs a reader", (d) => { for (const e of Object.values(d)) e.properties.schema = { const: 2 }; }],
    ["schema 2 in one event", "needs a reader", (d) => { d.dropped!.properties.schema = { const: 2 }; }],
    ["dropped removed", "dropped", (d) => { delete d.dropped; }],
    ["link.rssi optional", "link.rssi", (d) => { d.link!.required = without(d.link!.required, "rssi"); }],
    ["ap.type renamed", "ap.type", (d) => { d.ap!.properties.type = { const: "access_point" }; }],
    ["ap.type optional", "ap.type", (d) => { d.ap!.required = without(d.ap!.required, "type"); }],
    ["dropped.schema optional", "dropped.schema", (d) => {
      d.dropped!.required = without(d.dropped!.required, "schema");
    }],
  ])("a break is a problem: %s", (_, what, edit) => {
    const { problems } = devProblems(KEYS, SCHEMA, edited(edit));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(what);
  });

  test.each<[string, (d: Defs) => void]>([
    // A key contract.ts lets be null may stop being null.
    ["link.rssi non-null", (d) => { d.link!.properties.rssi = { type: "integer" }; }],
    ['ap.same_router optional ("added")', (d) => {
      d.ap!.required = d.ap!.required.filter((k) => k !== "same_router");
    }],
  ])("a compatible change passes: %s", (_, edit) => {
    expect(devProblems(KEYS, SCHEMA, edited(edit))).toEqual({ problems: [], news: [] });
  });

  test("a new schema number still reports the rest", () => {
    const { problems, news } = devProblems(KEYS, SCHEMA, edited((d) => {
      for (const e of Object.values(d)) e.properties.schema = { const: 2 };
      delete d.ap!.properties.freq;
      optionalExtra(d);
    }));
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toContain("ap.freq");
    expect(news).toEqual([expect.stringContaining("ap.extra")]);
  });

  test("a numeric key name is news, not type", () => {
    const { news } = devProblems(KEYS, SCHEMA, edited((d) => { d.ap!.properties["6"] = { type: ["integer", "null"] }; }));
    expect(news).toEqual([expect.stringContaining("ap.6")]);
  });

  test("the script's exit codes", () => {
    const script = fileURLToPath(new URL("./dev-schema.ts", import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    const dir = mkdtempSync(join(tmpdir(), "dev-schema-"));
    onTestFinished(() => rmSync(dir, { recursive: true }));
    const broken = join(dir, "broken.json");
    writeFileSync(broken, JSON.stringify(edited((d) => { delete d.ap!.properties.freq; })));
    const notJson = join(dir, "bad.json");
    writeFileSync(notJson, "{");
    expect(run(fileURLToPath(PINNED)).status).toBe(0);
    expect(run(broken).status).toBe(1);
    expect(run(join(dir, "missing.json")).status).toBe(2);
    expect(run(notJson).status).toBe(2);
    expect(run().status).toBe(2);
  });

  test("the script's output can't run workflow commands", () => {
    const script = fileURLToPath(new URL("./dev-schema.ts", import.meta.url));
    const dir = mkdtempSync(join(tmpdir(), "dev-schema-"));
    onTestFinished(() => rmSync(dir, { recursive: true }));
    // Names come from the fetched schema, and the runner obeys ::cmd:: at a line start and
    // ##[cmd] anywhere.
    const injected = join(dir, "injected.json");
    writeFileSync(injected, JSON.stringify(edited((d) => {
      d.ap!.properties["x\n::warning::fake"] = { type: ["integer", "null"] };
      d.ap!.properties["##[warning]fake"] = { type: ["integer", "null"] };
      d.dropped!.properties.schema = { const: "2\n::error::fake" };
    })));
    const run = (gha: boolean) => spawnSync(process.execPath, [script, injected], {
      encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: gha ? "true" : "" },
    });
    const local = run(false);
    expect(local.status).toBe(1);
    expect(local.stdout).toMatch(/^new: ap\.x ::warning::fake: new key$/m);
    expect(local.stdout).toMatch(/^break: schema: /m);
    expect(local.stdout + local.stderr).not.toMatch(/^::(warning|error)::/m);
    const ci = run(true);
    const lines = ci.stdout.trimEnd().split("\n");
    const token = /^::stop-commands::(\S+)$/.exec(lines[0]!)?.[1];
    expect(token).toBeDefined();
    expect(lines.at(-1)).toBe(`::${token}::`);
    expect(ci.stderr).toBe("");
  });
});
