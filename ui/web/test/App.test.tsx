// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Frame, Mode, RunState, ServerMsg } from "../../bridge/src/protocol.ts";
import { App } from "../src/App.tsx";
import { FakeSocket } from "./fakeSocket.ts";

const hello = (mode: Mode, run: RunState, first = 0): ServerMsg => ({ t: "hello", mode, showNames: false, first, run, error: null });
const dropped = (count: number): ServerMsg => ({ t: "event", e: { schema: 1, type: "dropped", count } });
const gets = (...frames: Frame[]) => act(() => {
  FakeSocket.all.at(-1)!.gets(...frames);
  vi.advanceTimersByTime(16);
});
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const sent = () => FakeSocket.all.at(-1)!.sent.splice(0).map((s) => JSON.parse(s) as unknown);

// jsdom has no layout: 1000 px of lines in a 200 px console.
const layout = { scrollHeight: 1000, clientHeight: 200, offsetHeight: 20, offsetTop: 0 };

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  for (const [k, value] of Object.entries(layout)) Object.defineProperty(HTMLElement.prototype, k, { configurable: true, value });
  render(<App />);
  FakeSocket.all[0]!.opens();
});
afterEach(() => {
  cleanup();
  for (const k of Object.keys(layout)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("each control sends its own message", () => {
  gets(hello("live", "idle"));
  click("Start");
  expect(sent()).toEqual([{ t: "start" }]);
  gets({ t: "run", run: "running", error: null });
  click("Stop");
  expect(sent()).toEqual([{ t: "stop" }]);
  click("replay");
  expect(sent()).toEqual([{ t: "mode", mode: "replay" }]);
  click("show names");
  expect(sent()).toEqual([{ t: "showNames", on: true }]);
  gets(hello("replay", "running"));
  click("live");
  expect(sent()).toEqual([{ t: "mode", mode: "live" }]);
});

test("live takes back a switch to replay that waits for the run to stop", () => {
  gets(hello("live", "running"));
  click("replay");
  gets({ t: "run", run: "stopping", error: null });
  click("live");
  expect(sent()).toEqual([{ t: "mode", mode: "replay" }, { t: "mode", mode: "live" }]);
});

test("a mode switch follows the newest line again, and a names toggle doesn't", () => {
  const region = () => screen.getByRole("region");
  gets([hello("live", "running"), dropped(1), dropped(2)]);
  const live = region();
  live.scrollTop = 10;
  fireEvent.scroll(live);
  gets([hello("live", "running", 1), dropped(2)]);
  expect(region()).toBe(live);
  gets([hello("replay", "running", 2), dropped(3), dropped(4)]);
  expect(region().scrollTop).toBe(1000);
});
