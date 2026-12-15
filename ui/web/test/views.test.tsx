// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { LinkEvent } from "../../bridge/src/contract.ts";
import { EventView } from "../src/EventView.tsx";
import { RunControls } from "../src/RunControls.tsx";
import { initialState, type UiState } from "../src/state.ts";
import { StatusBar } from "../src/StatusBar.tsx";

afterEach(cleanup);

const link: LinkEvent = {
  schema: 1, type: "link", cycle: 3, connected: true, wpa_state: "COMPLETED",
  bssid: "AP-1", ssid: "net-01", freq: 2412, rssi: -40, linkspeed: 72,
};
const open: UiState = { ...initialState, conn: "open", mode: "replay", link, cycle: 3 };
const live: UiState = { ...open, mode: "live", run: "idle" };

describe("StatusBar", () => {
  const bar = (s: UiState, onShowNames = () => {}, onMode = () => {}) =>
    render(<StatusBar state={s} onShowNames={onShowNames} onMode={onMode} />);
  const text = () => document.querySelector(".status-items")!.textContent;

  test("shows the link, version and cycle", () => {
    bar({ ...open, version: "1.1.0" });
    expect(text()).toBe("bridge connected · pi on net-01 ch1 -40 dbm · v1.1.0 · cycle #3");
  });

  test("copes with a missing or silent link", () => {
    bar({ ...open, link: null });
    expect(text()).toContain("pi link unknown · version unknown");
    cleanup();
    bar({ ...open, link: { ...link, connected: false } });
    expect(text()).toContain("pi not connected");
    cleanup();
    bar({ ...open, link: { ...link, ssid: null, freq: null, rssi: null } });
    expect(text()).toContain(" · pi connected · ");
  });

  test("hides stale items while disconnected", () => {
    bar({ ...open, conn: "closed" });
    expect(text()).toBe("bridge disconnected");
    expect(screen.getAllByRole("button").map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true, true]);
  });

  test("live mode shows the Pi's reach before the link", () => {
    bar({ ...live, pi: { online: true, latencyMs: 7, version: "2.0.0" } });
    expect(text()).toBe("bridge connected · pi online 7 ms · pi on net-01 ch1 -40 dbm · v2.0.0 · cycle #3");
    cleanup();
    bar({ ...live, pi: { online: true, latencyMs: null, version: null } });
    expect(text()).toContain(" · pi online · ");
    cleanup();
    bar({ ...live, pi: { online: false, latencyMs: null, version: null } });
    expect(text()).toContain(" · pi offline · ");
    // Red for a lost Pi.
    expect(screen.getByText("pi offline").className).toBe("bad");
  });

  test("the stream's version comes before the check's", () => {
    bar({ ...live, version: "2.0.1", pi: { online: true, latencyMs: 7, version: "2.0.0" } });
    expect(text()).toContain(" · v2.0.1 · ");
  });

  test("replay shows no reach", () => {
    bar({ ...open, pi: { online: true, latencyMs: 7, version: "2.0.0" } });
    expect(text()).not.toContain("online");
  });

  test("the mode is a pair of pills, the current one solid and pressed", () => {
    const onMode = vi.fn();
    bar(live, () => {}, onMode);
    const [l, r] = [screen.getByRole("button", { name: "live" }), screen.getByRole("button", { name: "replay" })];
    expect([l.className, l.getAttribute("aria-pressed")]).toEqual(["pill pill-solid", "true"]);
    expect([r.className, r.getAttribute("aria-pressed")]).toEqual(["pill", "false"]);
    fireEvent.click(r);
    expect(onMode).toHaveBeenCalledWith("replay");
  });

  test("announces only the connection", () => {
    bar(open);
    expect(screen.getByRole("status").textContent).toBe("bridge connected");
  });

  test("the toggle's label says what it does, without a pressed state", () => {
    const onShowNames = vi.fn();
    bar({ ...open, showNames: true }, onShowNames);
    const b = screen.getByRole("button", { name: "hide names" });
    expect(b.getAttribute("aria-pressed")).toBeNull();
    fireEvent.click(b);
    expect(onShowNames).toHaveBeenCalledWith(false);
  });
});

describe("RunControls", () => {
  const controls = (s: UiState) => {
    const on = { start: vi.fn(), stop: vi.fn() };
    render(<RunControls state={s} onStart={on.start} onStop={on.stop} />);
    return on;
  };
  const button = () => screen.getByRole("button") as HTMLButtonElement;

  test("Start is the one primary button while idle", () => {
    const on = controls(live);
    expect([button().textContent, button().className, button().disabled]).toEqual(["Start", "btn btn-primary", false]);
    expect(document.querySelectorAll(".btn-primary")).toHaveLength(1);
    fireEvent.click(button());
    expect(on.start).toHaveBeenCalledOnce();
  });

  test("Stop while running", () => {
    const on = controls({ ...live, run: "running" });
    expect([button().textContent, button().className]).toEqual(["Stop", "btn btn-secondary"]);
    fireEvent.click(button());
    expect(on.stop).toHaveBeenCalledOnce();
  });

  test("Starting and Stopping are disabled", () => {
    for (const [run, label] of [["starting", "Starting"], ["stopping", "Stopping"]] as const) {
      controls({ ...live, run });
      expect([button().textContent, button().disabled]).toEqual([label, true]);
      cleanup();
    }
  });

  test("none in replay, and none to press while disconnected", () => {
    for (const run of ["idle", "running"] as const) {
      controls({ ...open, run });
      expect(screen.queryByRole("button")).toBeNull();
      cleanup();
      controls({ ...live, run, conn: "closed" });
      expect(button().disabled).toBe(true);
      cleanup();
    }
  });
});

// jsdom has no layout, so each child of the console gets a height here, and the
// test plays the browser: it sets scrollTop, fires scroll and reports resizes.
describe("EventView", () => {
  let VIEW = 200;
  let height: (el: HTMLElement) => number;
  let resized: () => void;
  const above = (el: HTMLElement) => {
    let y = 0;
    for (let p = el.previousElementSibling; p; p = p.previousElementSibling) y += height(p as HTMLElement);
    return y;
  };
  const layout: Record<string, PropertyDescriptor> = {
    offsetTop: { get(this: HTMLElement) { return above(this); } },
    offsetHeight: { get(this: HTMLElement) { return height(this); } },
    scrollHeight: { get(this: HTMLElement) { return [...this.children].reduce((y, c) => y + height(c as HTMLElement), 0); } },
    clientHeight: { get: () => VIEW },
  };
  beforeEach(() => {
    VIEW = 200;
    height = () => 20;
    resized = () => {};
    for (const [k, d] of Object.entries(layout)) Object.defineProperty(HTMLElement.prototype, k, { configurable: true, ...d });
    vi.stubGlobal("ResizeObserver", class {
      private readonly cb: () => void;
      constructor(cb: () => void) { this.cb = cb; }
      observe() { resized = this.cb; }
      disconnect() {}
    });
  });
  afterEach(() => {
    cleanup();
    for (const k of Object.keys(layout)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k];
    vi.unstubAllGlobals();
  });

  const state = (from: number, to: number, text = "line"): UiState => ({
    ...open, first: from, lines: Array.from({ length: to - from }, (_, i) => `${text} ${from + i}`),
  });
  const region = () => screen.getByRole("region");
  const scrollTo = (y: number) => {
    region().scrollTop = y;
    fireEvent.scroll(region());
  };
  const bottom = () => region().scrollHeight - VIEW;
  const following = () => region().scrollTop >= bottom();
  // The line at the top of the view, and how much of it is scrolled past.
  const reading = () => {
    const el = [...region().children].find((c) => above(c as HTMLElement) + height(c as HTMLElement) > region().scrollTop) as HTMLElement;
    return [el.textContent, region().scrollTop - above(el)];
  };

  test("follows new lines until scrolled up by a line", () => {
    const { rerender } = render(<EventView state={state(0, 100)} />);
    expect(following()).toBe(true);
    scrollTo(bottom() - 20);
    rerender(<EventView state={state(0, 110)} />);
    expect(reading()).toEqual(["line 89", 0]);
    scrollTo(bottom());
    rerender(<EventView state={state(0, 120)} />);
    expect(following()).toBe(true);
  });

  test("holds the line being read while old ones drop off", () => {
    const { rerender } = render(<EventView state={state(0, 500)} />);
    scrollTo(200 * 20 + 5);
    rerender(<EventView state={state(44, 544)} />);
    expect(reading()).toEqual(["line 200", 5]);
    rerender(<EventView state={state(88, 588)} />);
    expect(reading()).toEqual(["line 200", 5]);
  });

  test("holds it through a names toggle that changes line heights", () => {
    const { rerender } = render(<EventView state={state(1000, 1500)} />);
    scrollTo(200 * 20 + 5);
    height = (el) => (Number(el.textContent!.split(" ")[1]) % 3 === 0 ? 40 : 20);
    rerender(<EventView state={state(1010, 1510, "named")} />);
    expect(reading()).toEqual(["named 1200", 5]);
  });

  test("stays on a line that got shorter", () => {
    height = () => 40;
    const { rerender } = render(<EventView state={state(0, 500)} />);
    scrollTo(200 * 40 + 25);
    height = () => 20;
    rerender(<EventView state={state(0, 500, "net")} />);
    expect(reading()).toEqual(["net 200", 19]);
  });

  test("holds it through a resize, whatever the browser did to scrollTop", () => {
    render(<EventView state={state(0, 500)} />);
    scrollTo(300 * 20 + 5);
    height = () => 15;
    region().scrollTop = 3000;
    act(() => resized());
    expect(reading()).toEqual(["line 300", 5]);
  });

  test("ignores the scroll a resize causes before it is handled", () => {
    render(<EventView state={state(0, 500)} />);
    scrollTo(300 * 20 + 5);
    VIEW = 100;
    height = () => 15;
    scrollTo(3000);
    act(() => resized());
    expect(reading()).toEqual(["line 300", 5]);
  });

  test("keeps following through a resize", () => {
    render(<EventView state={state(0, 100)} />);
    height = () => 30;
    act(() => resized());
    expect(following()).toBe(true);
  });

  test("goes to the oldest line when the one being read is gone", () => {
    const { rerender } = render(<EventView state={state(0, 500)} />);
    scrollTo(10 * 20);
    rerender(<EventView state={state(44, 544)} />);
    expect(reading()).toEqual(["line 44", 0]);
  });

  test("follows again after a new session that fits the view", () => {
    const { rerender } = render(<EventView state={state(500, 1000)} />);
    scrollTo(100 * 20);
    rerender(<EventView state={state(0, 5)} />);
    rerender(<EventView state={state(0, 50)} />);
    expect(following()).toBe(true);
  });

  test("the title bar says live only while a live run runs", () => {
    const clock = () => document.querySelector(".console-clock")!;
    const { rerender } = render(<EventView state={{ ...live, run: "running" }} />);
    expect([clock().textContent, clock().querySelector(".ok .live-dot") !== null]).toEqual(["live", true]);
    rerender(<EventView state={live} />);
    expect([clock().textContent, clock().querySelector(".live-dot")]).toEqual(["not running", null]);
  });

  test("the title bar says a replay is playing, and which cycle", () => {
    const clock = () => document.querySelector(".console-clock")!;
    const seen = () => [clock().textContent, clock().querySelector(".live-dot") !== null];
    const playing: UiState = { ...open, run: "running" };
    const { rerender } = render(<EventView state={{ ...playing, cycle: null }} />);
    expect(seen()).toEqual(["replaying", true]);
    rerender(<EventView state={playing} />);
    expect(seen()).toEqual(["replaying · cycle #3", true]);
    expect(clock().querySelector(".ok")).toBeNull();
    rerender(<EventView state={{ ...playing, run: "idle" }} />);
    expect(seen()).toEqual(["replay", false]);
  });

  test.each([live, open])("the title bar says disconnected while the bridge is away ($mode)", (s) => {
    render(<EventView state={{ ...s, run: "running", conn: "closed" }} />);
    const clock = document.querySelector(".console-clock")!;
    expect([clock.textContent, clock.querySelector(".live-dot, .ok")]).toEqual(["disconnected", null]);
  });

  test("an error on an empty console replaces the hint", () => {
    render(<EventView state={{ ...live, error: "Login failed." }} />);
    expect([...region().children].map((c) => [c.className, c.textContent])).toEqual([["err", "Login failed."]]);
  });

  test("scrolls down to an error that comes after the last line", () => {
    const s = state(0, 100);
    const { rerender } = render(<EventView state={s} />);
    scrollTo(bottom());
    rerender(<EventView state={{ ...s, error: "Lost the Pi." }} />);
    expect(following()).toBe(true);
  });

  test("live's empty console says how to begin, and an error is an err line", () => {
    const { rerender } = render(<EventView state={live} />);
    expect(region().textContent).toBe("press Start to scan");
    rerender(<EventView state={{ ...live, run: "starting" }} />);
    expect(region().textContent).toBe("waiting for events");
    rerender(<EventView state={{ ...live, lines: ["a"], error: "Lost the Pi." }} />);
    expect(region().querySelector(".err")!.textContent).toBe("Lost the Pi.");
  });

  test("skips name their causes, and in live mode the analyzer's version", () => {
    const causes = [{ what: "ap: dbm is missing", count: 38 }, { what: "not JSON", count: 2 }];
    const { rerender } = render(<EventView state={{ ...open, lines: ["a"], skipped: 40, causes, version: "1.0.1" }} />);
    const warn = () => region().querySelector(".warn")!.textContent;
    expect(warn()).toBe("40 lines skipped: 38 ap: dbm is missing, 2 not JSON");
    rerender(<EventView state={{ ...live, lines: ["a"], skipped: 40, causes, pi: { online: true, latencyMs: 7, version: "2.0.0" } }} />);
    expect(warn()).toBe("40 lines skipped: 38 ap: dbm is missing, 2 not JSON (analyzer v2.0.0)");
  });

  test("skips beyond the listed causes are counted as other", () => {
    const causes = ["a", "b", "c"].map((what) => ({ what, count: 10 }));
    render(<EventView state={{ ...open, lines: ["a"], skipped: 50, causes }} />);
    expect(region().querySelector(".warn")!.textContent).toBe("50 lines skipped: 10 a, 10 b, 10 c, 20 other");
  });

  test("shows the empty, skipped and refused states", () => {
    const { rerender } = render(<EventView state={{ ...open, lines: [] }} />);
    expect(region().textContent).toBe("waiting for events");
    rerender(<EventView state={{ ...open, lines: ["a"], skipped: 1, refused: "no" }} />);
    expect(region().querySelector(".warn")!.textContent).toMatch(/^1 line skipped/);
    expect(region().querySelector(".err")!.textContent).toBe("no");
  });
});
