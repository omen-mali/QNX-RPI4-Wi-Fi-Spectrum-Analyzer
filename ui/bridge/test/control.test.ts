import { describe, expect, test } from "vitest";
import { Control } from "../src/control.ts";
import { Masker } from "../src/mask.ts";
import type { Mode, ServerMsg } from "../src/protocol.ts";
import { Session } from "../src/session.ts";
import type { Source } from "../src/source.ts";
import { handSource } from "./fixtures.ts";

const EVENT = '{"schema":1,"type":"dropped","count":1}';
const REFUSED = '{"schema":2,"type":"scan"}';

type Hook = (why: "run" | "reset", control: Control) => void;

function make({ mode = "live" as Mode, hold = false, sources = {} as Partial<Record<Mode, Source>>, hook = undefined as Hook | undefined } = {}) {
  const live = handSource({ hold });
  const replay = handSource({ hold });
  const sent: ServerMsg[] = [];
  const log: string[] = [];
  const session = new Session(new Masker(), (m) => sent.push(m));
  const control: Control = new Control({
    sources: { live: live.source, replay: replay.source, ...sources },
    mode,
    session,
    changed: (why) => {
      log.push(`${why} ${control.mode} ${control.run}`);
      hook?.(why, control);
    },
  });
  return { control, session, live: live.runs, replay: replay.runs, log, sent };
}

// Whether p settles without anything else happening first.
const settled = async (p: Promise<void>) => {
  let done = false;
  void p.then(() => (done = true));
  await new Promise((r) => setImmediate(r));
  return done;
};

describe("Control", () => {
  test("goes from idle through starting and running to idle", async () => {
    const { control, live, log } = make();
    expect([control.run, control.error]).toEqual(["idle", null]);
    control.start();
    live[0]!.on.running();
    live[0]!.on.running();
    await control.stop();
    expect(log).toEqual(["reset live starting", "run live running", "run live stopping", "run live idle"]);
  });

  test("start twice runs one source", () => {
    const { control, live } = make();
    control.start();
    control.start();
    live[0]!.on.running();
    control.start();
    expect(live).toHaveLength(1);
  });

  test("start while stopping does nothing", async () => {
    const { control, live } = make({ hold: true });
    control.start();
    const stopped = control.stop();
    control.start();
    live[0]!.end();
    await stopped;
    expect(live).toHaveLength(1);
    expect(control.run).toBe("idle");
  });

  test("stop while starting stops it", async () => {
    const { control, live } = make({ hold: true });
    control.start();
    const stopped = control.stop();
    expect([control.run, live[0]!.stops]).toEqual(["stopping", 1]);
    live[0]!.on.running();
    expect(control.run).toBe("stopping");
    live[0]!.end();
    await stopped;
    expect(control.run).toBe("idle");
  });

  test("stop resolves after the source ended", async () => {
    const { control, live } = make({ hold: true });
    control.start();
    live[0]!.on.running();
    const first = control.stop();
    const second = control.stop();
    expect(await settled(first)).toBe(false);
    expect(await settled(second)).toBe(false);
    expect(live[0]!.stops).toBe(1);
    live[0]!.end();
    expect(await settled(first)).toBe(true);
    expect(await settled(second)).toBe(true);
  });

  test("setMode stops the run before the other source starts", async () => {
    const { control, live, replay, log } = make({ hold: true });
    control.start();
    live[0]!.on.running();
    const switched = control.setMode("replay");
    expect(await settled(switched)).toBe(false);
    expect([control.mode, control.run, replay.length]).toEqual(["live", "stopping", 0]);
    live[0]!.end();
    await switched;
    expect([control.mode, control.run, replay.length]).toEqual(["replay", "starting", 1]);
    expect(log.at(-1)).toBe("reset replay starting");
  });

  test("live waits for start after a switch, with a clean session", async () => {
    const { control, session, live, replay, log } = make({ mode: "replay" });
    control.start();
    replay[0]!.on.line(EVENT);
    await control.setMode("live");
    expect([control.mode, control.run, live.length]).toEqual(["live", "idle", 0]);
    expect(session.messages()).toEqual([]);
    expect(log.at(-1)).toBe("reset live idle");
  });

  test("setting the current mode leaves the run alone", async () => {
    const { control, live } = make();
    control.start();
    await control.setMode("live");
    expect([control.run, live[0]!.stops]).toEqual(["starting", 0]);
  });

  test("a mode without a source can't be set", async () => {
    const { control, replay } = make({ mode: "replay", sources: { live: undefined } });
    control.start();
    await control.setMode("live");
    expect([control.mode, replay[0]!.stops]).toEqual(["replay", 0]);
  });

  test.each([
    [["replay", "live"], "live", "idle", 0],
    [["replay", "live", "replay"], "replay", "starting", 1],
  ] as const)("the last of several switches wins, and nothing starts in between: %s", async (modes, mode, run, replays) => {
    const { control, live, replay } = make({ hold: true });
    control.start();
    const switches = modes.map((m) => control.setMode(m));
    live[0]!.end();
    control.start();
    await Promise.all(switches);
    expect([control.mode, control.run, live.length, replay.length]).toEqual([mode, run, 1, replays]);
  });

  test("an overtaken switch never completes a later one to the same mode", async () => {
    let fourth: Promise<void> | undefined;
    const { control, live, replay, log } = make({
      hold: true,
      hook: (why, c) => {
        if (why === "reset" && c.mode === "replay") fourth ??= c.setMode("live");
      },
    });
    control.start();
    const switches = (["replay", "live", "replay"] as const).map((m) => control.setMode(m));
    live[0]!.end();
    await Promise.all(switches);
    expect([control.mode, control.run, replay.length, replay[0]!.stops]).toEqual(["replay", "stopping", 1, 1]);
    expect(log).not.toContain("reset live idle");
    replay[0]!.end();
    await fourth;
    expect([control.mode, control.run]).toEqual(["live", "idle"]);
  });

  test("stop during a switch to replay stops the run, and the replay still starts", async () => {
    const { control, live, replay } = make({ hold: true });
    control.start();
    const switched = control.setMode("replay");
    const stopped = control.stop();
    live[0]!.end();
    await Promise.all([switched, stopped]);
    expect([control.mode, control.run, live[0]!.stops, replay.length]).toEqual(["replay", "starting", 1, 1]);
  });

  test("switching back while the replay stops starts it again", async () => {
    const { control, replay } = make({ mode: "replay", hold: true });
    control.start();
    const switches = [control.setMode("live"), control.setMode("replay")];
    replay[0]!.end();
    await Promise.all(switches);
    expect([control.mode, control.run, replay.length]).toEqual(["replay", "starting", 2]);
  });

  test("an end with an error leaves idle and the error", () => {
    const { control, live, log } = make();
    control.start();
    live[0]!.end("the Pi said no");
    expect([control.run, control.error]).toEqual(["idle", "the Pi said no"]);
    expect(log.at(-1)).toBe("run live idle");
  });

  test.each([
    [["replay"], "replay", "running"],
    [["replay", "live"], "live", "idle"],
  ] as const)("a switch keeps the error of the run it ended: %s", async (modes, mode, run) => {
    const { control, live, replay } = make({ hold: true });
    control.start();
    const switches = modes.map((m) => control.setMode(m));
    live[0]!.end("may still run");
    await Promise.all(switches);
    expect(control.error).toBe("may still run");
    replay[0]?.on.running();
    expect([control.mode, control.run, control.error]).toEqual([mode, run, "may still run"]);
  });

  test("a switch drops the error of a run that ended before it", async () => {
    const { control, live } = make();
    control.start();
    live[0]!.end("the Pi said no");
    await control.setMode("replay");
    expect([control.mode, control.error]).toEqual(["replay", null]);
  });

  test("an error never carries a raw MAC", () => {
    const { control, live } = make();
    control.start();
    live[0]!.end("no events in cap-02:00:00:00:00:42.jsonl");
    expect(control.error).toBe("no events in cap-AP-1.jsonl");
  });

  test("start clears the error and resets the session", () => {
    const { control, session, live, log } = make();
    control.start();
    live[0]!.on.line(EVENT);
    live[0]!.end("the Pi said no");
    expect(session.messages()).toHaveLength(1);
    control.start();
    expect([control.run, control.error]).toEqual(["starting", null]);
    expect(session.messages()).toEqual([]);
    expect(log.at(-1)).toBe("reset live starting");
  });

  test("a refusal stops the source", async () => {
    const { control, live } = make({ hold: true });
    control.start();
    live[0]!.on.running();
    for (const l of [REFUSED, REFUSED, EVENT]) live[0]!.on.line(l);
    expect([control.run, live[0]!.stops]).toEqual(["stopping", 1]);
    live[0]!.end();
    expect([control.run, control.error]).toEqual(["idle", null]);
  });

  test("a source can refuse or end before it returns", async () => {
    const refusing = handSource();
    const { control } = make({ sources: { live: (on) => {
      const run = refusing.source(on);
      on.line(REFUSED);
      return run;
    } } });
    control.start();
    expect([control.run, refusing.runs[0]!.stops]).toEqual(["idle", 1]);

    const ending = make({ sources: { live: (on) => {
      on.end("at once");
      return { stop: () => Promise.resolve(), abort: () => {} };
    } } });
    ending.control.start();
    expect([ending.control.run, ending.control.error]).toEqual(["idle", "at once"]);
    expect(await settled(ending.control.stop())).toBe(true);
  });

  test("abort ends the run with its error", () => {
    const { control } = make();
    control.abort("lost");
    expect(control.error).toBeNull();
    control.start();
    control.abort("lost");
    expect([control.run, control.error]).toEqual(["idle", "lost"]);
  });

  test("close waits for stop", async () => {
    const { control, live, replay } = make({ hold: true });
    control.start();
    const switched = control.setMode("replay");
    const closed = control.close();
    expect(await settled(closed)).toBe(false);
    expect(live[0]!.stops).toBe(1);
    live[0]!.end();
    await Promise.all([closed, switched]);
    control.start();
    await control.setMode("replay");
    expect([live.length, replay.length]).toEqual([1, 0]);
  });
});
