import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { captureLines, replaySource } from "../src/replay.ts";
import type { SourceRun } from "../src/source.ts";
import { asCycle } from "./fixtures.ts";

const start = (periodMs: number) =>
  `{"schema":1,"type":"start","version":"1.1.0","iface":"wlan0","country":"US","radio_country":null,"period_ms":${periodMs},"wake_tolerance_ns":0}`;

describe("captureLines", () => {
  test("splits LF and CRLF alike and drops only empty lines", () => {
    expect(captureLines("a\n\n   \nb\n")).toEqual(["a", "   ", "b"]);
    expect(captureLines("a\r\n\r\n   \r\nb\r\n")).toEqual(["a", "   ", "b"]);
  });
});

describe("replay", () => {
  let got: string[];
  let running: number;
  let ended: (string | null)[];
  const onLine = (l: string) => void got.push(l);
  const play = (lines: string[], opts: { periodMs?: number; loop: boolean }, line = onLine) =>
    replaySource(lines, "cap.jsonl", opts)({ line, running: () => running++, end: (e) => ended.push(e) });

  beforeEach(() => {
    vi.useFakeTimers();
    got = [];
    running = 0;
    ended = [];
  });
  afterEach(() => vi.useRealTimers());

  test("paces cycles without a start event", () => {
    play([...asCycle(3), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toEqual(asCycle(3));
    vi.advanceTimersByTime(9999);
    expect(got).toHaveLength(44);
    vi.advanceTimersByTime(1);
    expect(got).toEqual([...asCycle(3), ...asCycle(4)]);
    expect(ended).toEqual([null]);
  });

  test("uses start.period_ms", () => {
    play([start(2000), ...asCycle(3), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(1999);
    expect(got).toEqual([start(2000), ...asCycle(3)]);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(89);
  });

  test("periodMs overrides start.period_ms", () => {
    play([start(2000), ...asCycle(3), ...asCycle(4)], { periodMs: 50, loop: false });
    vi.advanceTimersByTime(49);
    expect(got).toHaveLength(45);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(89);
  });

  test("stops", () => {
    const run = play([...asCycle(3), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    void run.stop();
    void run.stop();
    vi.advanceTimersByTime(60_000);
    expect(got).toHaveLength(44);
    expect(ended).toEqual([null]);
  });

  test("loops", () => {
    play([...asCycle(3), ...asCycle(4)], { periodMs: 100, loop: true });
    vi.advanceTimersByTime(200);
    expect(got).toEqual([...asCycle(3), ...asCycle(4), ...asCycle(3)]);
    expect(ended).toEqual([]);
  });

  test("lines after the last cycle go out with it", () => {
    const shutdown = '{"schema":1,"type":"shutdown","exit_code":0}';
    play([...asCycle(3), shutdown], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toEqual([...asCycle(3), shutdown]);
    expect(ended).toEqual([null]);
  });

  test("a dropped line inside a cycle stays in it", () => {
    const dropped = '{"schema":1,"type":"dropped","count":2}';
    const c3 = asCycle(3);
    play([...c3.slice(0, 5), dropped, ...c3.slice(5), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toHaveLength(45);
  });

  test("stops when stopped from inside onLine", () => {
    const run = play([...asCycle(3), ...asCycle(4)], { periodMs: 100, loop: true }, (l) => {
      got.push(l);
      void run.stop();
    });
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(1);
    expect(ended).toEqual([null]);
  });

  test("ignores a start period outside 1 to 600000 ms", () => {
    for (const ms of [0, 600_001, 3_000_000_000]) {
      got = [];
      const run = play([start(ms), ...asCycle(3)], { loop: true });
      vi.advanceTimersByTime(9999);
      expect(got, String(ms)).toHaveLength(45);
      vi.advanceTimersByTime(1);
      expect(got, String(ms)).toHaveLength(90);
      void run.stop();
    }
  });

  test("keeps a start period of 1 or 600000 ms", () => {
    for (const ms of [1, 600_000]) {
      got = [];
      const run = play([start(ms), ...asCycle(3)], { loop: true });
      vi.advanceTimersByTime(ms - 1);
      expect(got, String(ms)).toHaveLength(45);
      vi.advanceTimersByTime(1);
      expect(got, String(ms)).toHaveLength(90);
      void run.stop();
    }
  });

  test("the first valid start sets the period", () => {
    play([start(20), start(5000), ...asCycle(3), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(20);
    expect(got).toHaveLength(90);
  });

  test("a start after a refused line doesn't set the period", () => {
    const refused = '{"schema":2,"type":"scan"}';
    play([...asCycle(3), ...asCycle(4), refused, start(600_000)], { loop: false });
    vi.advanceTimersByTime(10_000);
    expect(got).toHaveLength(90);
  });

  test("parses each line once before playing", () => {
    const parse = vi.spyOn(JSON, "parse");
    const lines = [...asCycle(3), ...asCycle(4)];
    play(lines, { loop: false });
    expect(parse).toHaveBeenCalledTimes(lines.length);
    parse.mockRestore();
  });

  test("ends once when stopped on the last line", () => {
    const run = play(['{"schema":1,"type":"dropped","count":1}'], { loop: false }, (l) => {
      got.push(l);
      void run.stop();
    });
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(1);
    expect(ended).toEqual([null]);
  });

  test("nothing follows an end from inside running", () => {
    const calls: string[] = [];
    for (const how of ["stop", "abort"] as const) {
      calls.length = 0;
      const run: SourceRun = replaySource(['{"schema":1,"type":"dropped","count":1}'], "cap.jsonl", { loop: true })({
        line: () => calls.push("line"),
        running: () => {
          calls.push("running");
          if (how === "stop") void run.stop();
          else run.abort("gone");
        },
        end: () => calls.push("end"),
      });
      vi.advanceTimersByTime(1000);
      expect(calls).toEqual(["running", "end"]);
    }
  });

  test("abort ends with its error", () => {
    const run = play([...asCycle(3), ...asCycle(4)], { periodMs: 100, loop: true });
    vi.advanceTimersByTime(0);
    run.abort("gone");
    vi.advanceTimersByTime(1000);
    expect(got).toHaveLength(44);
    expect(ended).toEqual(["gone"]);
  });

  test("is running from its first line on", () => {
    play(asCycle(3), { loop: true }, (l) => {
      expect(running).toBe(1);
      got.push(l);
    });
    expect(running).toBe(0);
    vi.advanceTimersByTime(0);
    expect(got).toHaveLength(44);
    vi.advanceTimersByTime(10_000);
    expect(got).toHaveLength(88);
  });

  test("a capture without any event ends with an error", () => {
    const junk = ["not json", '{"schema":1,"type":"future"}'];
    for (const lines of [junk, []]) {
      got = [];
      ended = [];
      play(lines, { periodMs: 100, loop: true });
      vi.advanceTimersByTime(1000);
      // Played once, so the page can say why each line was skipped.
      expect(got).toEqual(lines);
      expect(ended).toEqual(["no events this UI reads in cap.jsonl"]);
    }
  });

  test("a refused line explains a capture without events by itself", () => {
    play(["not json", '{"schema":2,"type":"scan"}'], { periodMs: 100, loop: true });
    vi.advanceTimersByTime(1000);
    expect(ended).toEqual([null]);
  });

  test("takes the period from a valid start only", () => {
    const bad = '{"schema":1,"type":"start","period_ms":4}';
    play([bad, start(2000), ...asCycle(3), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(1999);
    expect(got).toHaveLength(46);
    vi.advanceTimersByTime(1);
    expect(got).toHaveLength(90);
  });

  test("a malformed line inside a cycle doesn't split it", () => {
    const c3 = asCycle(3);
    const bad = '{"schema":1,"type":"ap","cycle":"x"}';
    play([...c3.slice(0, 1), bad, ...c3.slice(1), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toHaveLength(45);
  });

  test("a rejected line with a numeric cycle doesn't split its cycle", () => {
    const c3 = asCycle(3);
    const bad = '{"schema":1,"type":"ap","cycle":99}';
    play([...c3.slice(0, 1), bad, ...c3.slice(1), ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toEqual([c3[0], bad, ...c3.slice(1)]);
  });

  test("a line between two cycles goes out with the later one", () => {
    const overrun = '{"schema":1,"type":"overrun","skipped":1,"total":1}';
    play([...asCycle(3), overrun, ...asCycle(4)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toEqual(asCycle(3));
    vi.advanceTimersByTime(10_000);
    expect(got.slice(44)).toEqual([overrun, ...asCycle(4)]);
  });

  test("a failed scan is a cycle of its own", () => {
    const failed = '{"schema":1,"type":"scan_failed","cycle":4,"reason":"SCAN not accepted"}';
    play([...asCycle(3), failed, ...asCycle(5)], { loop: false });
    vi.advanceTimersByTime(10_000);
    expect(got).toEqual([...asCycle(3), failed]);
  });

  test("handles a long run of lines without a cycle", () => {
    const filler = Array<string>(200_000).fill('{"schema":1,"type":"dropped","count":1}');
    play([...filler, ...asCycle(3)], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toHaveLength(200_044);
  });

  test("handles a long run of lines after the last cycle", () => {
    const filler = Array<string>(200_000).fill('{"schema":1,"type":"dropped","count":1}');
    play([...asCycle(3), ...filler], { loop: false });
    vi.advanceTimersByTime(0);
    expect(got).toHaveLength(200_044);
    expect(ended).toEqual([null]);
  });
});
