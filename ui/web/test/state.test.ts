import { describe, expect, test } from "vitest";
import type { AnalyzerEvent, LinkEvent } from "../../bridge/src/contract.ts";
import type { ServerMsg } from "../../bridge/src/protocol.ts";
import { initialState, reduce, type UiState } from "../src/state.ts";

const hello: ServerMsg = { t: "hello", mode: "replay", showNames: true, first: 0, run: "running", error: null };
const ev = (e: AnalyzerEvent): ServerMsg => ({ t: "event", e });
const link: LinkEvent = {
  schema: 1, type: "link", cycle: 3, connected: true, wpa_state: "COMPLETED",
  bssid: "AP-1", ssid: "net-01", freq: 2412, rssi: -40, linkspeed: 72,
};
const start: AnalyzerEvent = {
  schema: 1, type: "start", version: "1.1.0", iface: "wlan0", country: "US",
  radio_country: null, period_ms: 10000, wake_tolerance_ns: 0,
};
const scan = (cycle: number): AnalyzerEvent => ({
  schema: 1, type: "scan", cycle, mono_ms: 1, scan_ms: 2, ap_count: 3, truncated: false,
});
const run = (msgs: ServerMsg[], s: UiState = initialState) => msgs.reduce(reduce, s);

describe("reduce", () => {
  test("hello resets the view", () => {
    const before = run([hello, ev(start), ev(scan(3)), ev(link), { t: "skipped", count: 2, causes: [{ what: "not JSON", count: 2 }] },
      { t: "pi", online: true, latencyMs: 7, version: "2.0.0" }, { t: "refused", message: "no" }, { t: "run", run: "idle", error: "x" }]);
    expect(before.lines).toHaveLength(3);
    const s = reduce({ ...before, conn: "closed" }, { ...hello, mode: "live", showNames: false, first: 7 });
    expect(s).toEqual({ ...initialState, conn: "open", mode: "live", showNames: false, first: 7, run: "running" });
  });

  test("hello takes the run and its error", () => {
    const s = run([{ ...hello, run: "idle", error: "Lost the Pi." }]);
    expect([s.run, s.error, s.pi, s.causes]).toEqual(["idle", "Lost the Pi.", null, []]);
  });

  test("a run change keeps the lines", () => {
    let s = run([{ ...hello, mode: "live", run: "starting" }, ev(scan(3)), ev(scan(4))]);
    for (const [to, error] of [["running", null], ["stopping", null], ["idle", "x"]] as const) {
      s = reduce(s, { t: "run", run: to, error });
      expect([s.run, s.error, s.lines.length]).toEqual([to, error, 2]);
    }
  });

  test("a mode switch clears them", () => {
    const s = run([hello, ev(scan(3)), { ...hello, mode: "live", run: "idle" }]);
    expect([s.mode, s.lines]).toEqual(["live", []]);
  });

  test("pi sets the reach and the version the check found", () => {
    const s = run([{ ...hello, mode: "live", run: "idle" }, { t: "pi", online: true, latencyMs: 7, version: "2.0.0" }]);
    expect(s.pi).toEqual({ online: true, latencyMs: 7, version: "2.0.0" });
  });

  test("status without start", () => {
    const s = run([hello, ev(scan(3)), ev(link)]);
    expect(s.version).toBeNull();
    expect(s.link).toEqual(link);
    expect(s.cycle).toBe(3);
  });

  test("the cycle follows every event that carries one", () => {
    const s = run([hello, ev(scan(3)), ev({ schema: 1, type: "dropped", count: 1 }), ev({ ...link, cycle: 4 })]);
    expect(s.cycle).toBe(4);
  });

  test("a link without a signal takes it from the connected AP", () => {
    const ap = (cycle: number, dbm: number, own: boolean): AnalyzerEvent => ({
      schema: 1, type: "ap", cycle, bssid: "AP-1", ssid: "net-01", freq: 2412, ch: 1, band: "2.4", dbm,
      own, same_radio: own, same_router: own,
    });
    const silent = { ...link, rssi: null };
    expect(run([hello, ev(ap(3, -35, true)), ev(ap(3, -80, false)), ev(silent)]).link?.rssi).toBe(-35);
    // Its own signal wins, and one from another cycle doesn't count.
    expect(run([hello, ev(ap(3, -35, true)), ev(link)]).link?.rssi).toBe(-40);
    expect(run([hello, ev(ap(2, -35, true)), ev(silent)]).link?.rssi).toBeNull();
    expect(run([hello, ev(ap(3, -35, true)), ev({ ...silent, connected: false })]).link?.rssi).toBeNull();
  });

  test("a failed scan moves the cycle on and keeps the link", () => {
    const s = run([hello, ev(link), ev({ schema: 1, type: "scan_failed", cycle: 4, reason: "SCAN not accepted" })]);
    expect([s.cycle, s.link]).toEqual([4, link]);
  });

  test("start sets the version", () => {
    expect(run([hello, ev(start)]).version).toBe("1.1.0");
  });

  test("keeps the last 500 lines", () => {
    const events = Array.from({ length: 600 }, (_, i) => ev({ schema: 1, type: "dropped", count: i + 1 }));
    const s = run([hello, ...events]);
    expect(s.lines).toHaveLength(500);
    expect(s.lines.at(-1)).toBe("dropped  count 600");
    expect(s.lines[0]).toBe("dropped  count 101");
    expect(s.first).toBe(100);
    // A resent backlog starts later, and its lines keep their numbers.
    const again = run([{ ...hello, first: 90 }, ...events.slice(90)], s);
    expect([again.first, again.lines]).toEqual([s.first, s.lines]);
  });

  test("refused is kept", () => {
    const s = run([hello, { t: "refused", message: "no" }, ev(scan(4))]);
    expect(s.refused).toBe("no");
  });

  test("skipped and conn", () => {
    expect(reduce(initialState, { t: "skipped", count: 4, causes: [] }).skipped).toBe(4);
    const causes = [{ what: "not JSON", count: 3 }, { what: "ap: dbm is missing", count: 1 }];
    expect(reduce(initialState, { t: "skipped", count: 4, causes }).causes).toEqual(causes);
    expect(reduce(initialState, { t: "conn", conn: "closed" }).conn).toBe("closed");
  });
});
