import { describe, expect, test } from "vitest";
import { fixture } from "../../bridge/test/fixtures.ts";
import { parseLine, type AnalyzerEvent } from "../../bridge/src/contract.ts";
import { Masker } from "../../bridge/src/mask.ts";
import { formatEvent } from "../src/format.ts";

function parse(line: string): AnalyzerEvent {
  const r = parseLine(line);
  if (r.kind !== "event") throw new Error(`not an event: ${line}`);
  return r.event;
}

// What the page prints for a capture with names hidden.
function printed(name: string): string[] {
  const m = new Masker();
  return fixture(name).map((l) => formatEvent(m.maskEvent(parse(l), false)));
}

const basic = printed("basic-cycle.jsonl");
const edge = printed("edge-cycle.jsonl");
const line = (json: string) => formatEvent(parse(json));

describe("formatEvent", () => {
  test("scan", () => {
    expect(basic[0]).toBe("scan  #3  8 aps  5053 ms");
    expect(edge[0]).toBe("scan  #1099511627776  1 aps  30000 ms  truncated");
  });

  test("ap", () => {
    expect(basic[2]).toBe("ap    AP-2  net-02  ch1  -70 dbm");
    expect(basic.find((l) => l.includes("<hidden>"))).toBe("ap    AP-4  <hidden>  ch6  -60 dbm");
  });

  test("link", () => {
    expect(basic.find((l) => l.startsWith("link"))).toBe("link  AP-6  net-05  ch11  -65 dbm  72 mbit/s");
    expect(edge.find((l) => l.startsWith("link"))).toBe("link  AP-2  net-02");
    expect(line('{"schema":1,"type":"link","cycle":1,"connected":false,"wpa_state":"SCANNING","bssid":null,"ssid":null,"freq":null,"rssi":null,"linkspeed":null}'))
      .toBe("link  not connected  SCANNING");
  });

  test("channel", () => {
    expect(basic).toContain("chan  ch6  3 aps  score 28.0");
  });

  test("analysis", () => {
    expect(basic.at(-1)).toBe("best  2.4: ch11 (95.0)  5: ch40 (85.0)");
    expect(edge.at(-1)).toBe("best  2.4: ch6 (-12.3)  5: -");
  });

  test("scan_failed", () => {
    expect(line('{"schema":1,"type":"scan_failed","cycle":7,"reason":"no scan results event"}'))
      .toBe("fail  #7  no scan results event");
  });

  test("start, overrun, dropped and shutdown", () => {
    expect(line('{"schema":1,"type":"start","version":"1.1.0","iface":"wlan0","country":"US","radio_country":null,"period_ms":10000,"wake_tolerance_ns":0}'))
      .toBe("start  v1.1.0  wlan0  US  10000 ms");
    expect(line('{"schema":1,"type":"overrun","skipped":1,"total":2}')).toBe("overrun  skipped 1  total 2");
    expect(line('{"schema":1,"type":"dropped","count":3}')).toBe("dropped  count 3");
    expect(line('{"schema":1,"type":"shutdown","exit_code":0}')).toBe("shutdown  exit 0");
  });

  test("5 GHz link channels", () => {
    expect(line('{"schema":1,"type":"link","cycle":1,"connected":true,"wpa_state":"COMPLETED","bssid":"02:00:00:00:00:01","ssid":"a","freq":5180,"rssi":-50,"linkspeed":null}'))
      .toBe("link  02:00:00:00:00:01  a  ch36  -50 dbm");
  });
});
