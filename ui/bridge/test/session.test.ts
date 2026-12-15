import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Masker } from "../src/mask.ts";
import type { ServerMsg } from "../src/protocol.ts";
import { Session } from "../src/session.ts";
import { asCycle } from "./fixtures.ts";

const MAC = /[0-9a-f]{2}(:[0-9a-f]{2}){5}/i;
const REFUSED = '{"schema":2,"type":"scan"}';
const START =
  '{"schema":1,"type":"start","version":"1.1.0","iface":"wlan0","country":"US","radio_country":null,"period_ms":10000,"wake_tolerance_ns":0}';
const dropped = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => `{"schema":1,"type":"dropped","count":${from + i}}`);
const events = (msgs: ServerMsg[]) => msgs.flatMap((m) => (m.t === "event" ? [m.e] : []));

function make(masker = new Masker()) {
  const sent: ServerMsg[] = [];
  const session = new Session(masker, (m) => sent.push(m));
  return { session, sent, feed: (lines: string[]) => lines.map((l) => session.line(l)) };
}

describe("Session", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  test("sends each event and keeps it, masked", () => {
    const { session, sent, feed } = make();
    expect(new Set(feed(asCycle(3)))).toEqual(new Set(["ok"]));
    for (const msgs of [sent, session.messages()]) {
      expect(events(msgs)).toHaveLength(44);
      expect(JSON.stringify(msgs)).not.toMatch(MAC);
      expect(events(msgs).find((e) => e.type === "link")).toMatchObject({ ssid: "net-05", bssid: "AP-6" });
    }
  });

  test("showNames applies to what is kept and what comes", () => {
    const { session, sent, feed } = make();
    feed(asCycle(3));
    session.showNames = true;
    sent.length = 0;
    feed(asCycle(4));
    for (const msgs of [sent, session.messages()]) {
      expect(events(msgs).findLast((e) => e.type === "link")).toMatchObject({ ssid: "net-06", bssid: "AP-6" });
    }
  });

  test("shown names never carry a raw BSSID", () => {
    const { session, sent, feed } = make();
    session.showNames = true;
    feed(['{"schema":1,"type":"ap","cycle":3,"bssid":"02:00:00:00:00:31","ssid":"02:00:00:00:00:77",' +
      '"freq":2412,"ch":1,"band":"2.4","dbm":-45,"own":false,"same_radio":false,"same_router":false}']);
    expect(events(sent)).toHaveLength(1);
    expect(JSON.stringify([sent, session.messages()])).not.toMatch(MAC);
  });

  test("keeps the newest 2000 events", () => {
    const { session, feed } = make();
    feed(dropped(2001));
    const kept = events(session.messages());
    expect(kept).toHaveLength(2000);
    expect(kept[0]).toMatchObject({ count: 2 });
    expect(kept.at(-1)).toMatchObject({ count: 2001 });
    expect(session.first).toBe(1);
  });

  test("the last start outlives the backlog", () => {
    const { session, feed } = make();
    feed([START, ...dropped(1999)]);
    expect(events(session.messages()).filter((e) => e.type === "start")).toHaveLength(1);
    feed(dropped(2000));
    const kept = events(session.messages());
    expect(kept).toHaveLength(2001);
    expect(kept[0]).toMatchObject({ type: "start", version: "1.1.0" });
    // 4000 events, 2000 kept, and the start takes the number before them.
    expect(session.first).toBe(1999);
  });

  test("a refused line ends the session", () => {
    const { session, sent, feed } = make();
    const refused = { t: "refused", message: expect.stringContaining("schema 2") };
    expect(feed([REFUSED, ...asCycle(3), REFUSED])).toEqual(Array(46).fill("refused"));
    expect(sent).toEqual([refused]);
    expect(session.messages()).toEqual([refused]);
  });

  test("reset keeps numbering", () => {
    const { session, feed } = make();
    feed(dropped(500));
    session.reset();
    expect(session.first).toBe(500);
    feed(dropped(1, 77));
    expect(session.first).toBe(500);
    expect(events(session.messages())).toMatchObject([{ count: 77 }]);
  });

  test("numbering carries on across an eviction and two resets", () => {
    const { session, feed } = make();
    feed(dropped(2001));
    session.reset();
    expect(session.first).toBe(2001);
    feed(dropped(1));
    session.reset();
    expect(session.first).toBe(2002);
  });

  test("reset clears the start, the skips and the refusal", () => {
    const { session, sent, feed } = make();
    feed([START, "not json", REFUSED]);
    session.reset();
    expect(session.messages()).toEqual([]);
    sent.length = 0;
    vi.advanceTimersByTime(5000);
    expect(sent).toEqual([]);
    expect(feed(dropped(1))).toEqual(["ok"]);
  });

  test("a label outlives a reset", () => {
    const { session, sent, feed } = make();
    const cycle = asCycle(3);
    feed(cycle);
    session.reset();
    sent.length = 0;
    feed(cycle.filter((l) => l.includes('"type":"link"')));
    expect(events(sent)).toMatchObject([{ bssid: "AP-6" }]);
  });

  test("skipped goes out at most once a second", () => {
    const { session, sent, feed } = make();
    const bad = [...Array<string>(30).fill('{"schema":1,"type":"dropped"}'), ...Array<string>(20).fill("not json")];
    feed(bad);
    vi.advanceTimersByTime(999);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    const first = {
      t: "skipped",
      count: 50,
      causes: [{ what: "dropped: count is missing", count: 30 }, { what: "not JSON", count: 20 }],
    };
    expect(sent).toEqual([first]);
    expect(session.messages()).toEqual([first]);
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(1);
    feed(["not json"]);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ count: 51, causes: [{ count: 30 }, { count: 21 }] });
  });

  test("skipped goes out every second while bad lines keep coming", () => {
    const { sent, feed } = make();
    for (let i = 0; i < 30; i++) {
      feed(["not json"]);
      vi.advanceTimersByTime(100);
    }
    expect(sent.map((m) => (m.t === "skipped" ? m.count : null))).toEqual([10, 20, 30]);
  });

  test("skipped goes out again after a reset", () => {
    const { session, sent, feed } = make();
    feed(["not json"]);
    vi.advanceTimersByTime(500);
    session.reset();
    feed(['{"schema":1,"type":"future"}']);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([{ t: "skipped", count: 1, causes: [{ what: "unknown event type", count: 1 }] }]);
  });

  test("names the three most common causes of skips", () => {
    const { session, feed } = make();
    const bad = (line: string, n: number) => Array<string>(n).fill(line);
    feed([
      ...bad("not json", 1),
      ...bad('{"schema":1,"type":"future"}', 2),
      ...bad('{"schema":1,"type":"dropped"}', 4),
      ...bad('{"schema":1,"type":"dropped","count":"x"}', 3),
    ]);
    expect(session.messages()).toEqual([{
      t: "skipped",
      count: 10,
      causes: [
        { what: "dropped: count is missing", count: 4 },
        { what: "dropped: count has the wrong type", count: 3 },
        { what: "unknown event type", count: 2 },
      ],
    }]);
  });

  test("close sends nothing more", () => {
    const { session, sent, feed } = make();
    feed(["not json"]);
    session.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(sent).toEqual([]);
  });
});
