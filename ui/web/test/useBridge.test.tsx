// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ServerMsg } from "../../bridge/src/protocol.ts";
import { useBridge } from "../src/useBridge.ts";
import { FakeSocket } from "./fakeSocket.ts";

const hello: ServerMsg = { t: "hello", mode: "replay", showNames: false, first: 0, run: "running", error: null };
const dropped = (count: number): ServerMsg => ({ t: "event", e: { schema: 1, type: "dropped", count } });
const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const last = () => FakeSocket.all.at(-1)!;

beforeEach(() => {
  FakeSocket.all = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("applies messages in batches, one after another", () => {
  const { result } = renderHook(() => useBridge());
  expect(last().url).toBe(`ws://${location.host}/ws`);
  last().opens();
  last().gets(hello, dropped(1));
  expect(result.current[0].lines).toEqual([]);
  tick(16);
  expect(result.current[0]).toMatchObject({ conn: "open", lines: ["dropped  count 1"] });
  last().gets(dropped(2));
  tick(16);
  expect(result.current[0].lines).toEqual(["dropped  count 1", "dropped  count 2"]);
});

test("reconnects, and is connected again only after the hello", () => {
  const { result } = renderHook(() => useBridge());
  last().opens();
  last().gets(hello, dropped(1));
  tick(16);
  act(() => last().closes());
  expect(result.current[0].conn).toBe("closed");
  tick(1999);
  expect(FakeSocket.all).toHaveLength(1);
  tick(1);
  expect(FakeSocket.all).toHaveLength(2);
  act(() => last().opens());
  expect(result.current[0].conn).toBe("closed");
  last().gets(hello);
  tick(16);
  expect(result.current[0]).toMatchObject({ conn: "open", lines: [] });
});

test("applies a frame of several messages at once", () => {
  const { result } = renderHook(() => useBridge());
  last().gets([hello, dropped(1), dropped(2)]);
  tick(16);
  expect(result.current[0].lines).toHaveLength(2);
});

test("a close right after the hello still reads as closed", () => {
  const { result } = renderHook(() => useBridge());
  last().gets([hello, dropped(1)]);
  act(() => last().closes());
  expect(result.current[0]).toMatchObject({ conn: "closed", lines: ["dropped  count 1"] });
  tick(16);
  expect(result.current[0].conn).toBe("closed");
});

test("a remount under StrictMode leaves one connection", () => {
  renderHook(() => useBridge(), { wrapper: StrictMode });
  expect(FakeSocket.all).toHaveLength(2);
  const [first] = FakeSocket.all;
  expect(first!.readyState).toBe(2);
  act(() => first!.closes());
  tick(5000);
  expect(FakeSocket.all).toHaveLength(2);
});

test("unmounting cancels the batch and the retry", () => {
  const { unmount } = renderHook(() => useBridge());
  last().opens();
  last().gets(hello);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  const again = renderHook(() => useBridge());
  act(() => last().closes());
  expect(vi.getTimerCount()).toBe(1);
  again.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

test("sends only while the socket is open", () => {
  const { result } = renderHook(() => useBridge());
  result.current[1]({ t: "showNames", on: true });
  last().opens();
  result.current[1]({ t: "showNames", on: false });
  expect(last().sent).toEqual(['{"t":"showNames","on":false}']);
});
