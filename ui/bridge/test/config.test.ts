import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readConfig } from "../src/config.ts";

const ROOT = "/repo";

describe("config", () => {
  test("defaults", () => {
    expect(loadConfig({}, {}, ROOT)).toEqual({
      port: 8787,
      replayFile: "/repo/fixtures/jsonl/pi-capture.jsonl",
      periodMs: undefined,
    });
  });

  test("the environment wins over ui.env", () => {
    const c = loadConfig(
      { WSA_UI_PORT: "9000", WSA_REPLAY: "captures/a.jsonl", WSA_REPLAY_PERIOD_MS: "500" },
      { WSA_UI_PORT: "9001" },
      ROOT,
    );
    expect(c).toEqual({ port: 9001, replayFile: "/repo/captures/a.jsonl", periodMs: 500 });
    expect(loadConfig({}, { WSA_REPLAY: "/abs/b.jsonl" }, ROOT).replayFile).toBe("/abs/b.jsonl");
  });

  test("the Pi's settings, with WSA_REPO from the repo root", () => {
    const file = { WSA_REPO: "../analyzer", WSA_PI: "me@192.0.2.1", WSA_IFACE: "wlan1", WSA_COUNTRY: "de" };
    expect(loadConfig(file, { WSA_COUNTRY: "US" }, ROOT)).toMatchObject({
      repo: "/analyzer", pi: "me@192.0.2.1", iface: "wlan1", country: "US",
    });
    expect(loadConfig({ WSA_REPO: "/abs/analyzer" }, {}, ROOT).repo).toBe("/abs/analyzer");
  });

  test("an empty Pi setting is unset", () => {
    const empty = { WSA_REPO: "", WSA_PI: "", WSA_IFACE: "", WSA_COUNTRY: "" };
    expect(loadConfig(empty, {}, ROOT)).toMatchObject({ repo: undefined, pi: undefined, iface: undefined, country: undefined });
    expect(loadConfig({ WSA_PI: "me@192.0.2.1" }, { WSA_PI: "" }, ROOT).pi).toBeUndefined();
  });

  test("readConfig reads ui.env when there is one", () => {
    const root = mkdtempSync(join(tmpdir(), "wsa-ui-config-"));
    try {
      expect(readConfig(root, {}).port).toBe(8787);
      writeFileSync(join(root, "ui.env"), "WSA_UI_PORT=09000\n");
      expect(readConfig(root, {}).port).toBe(9000);
      expect(readConfig(root, { WSA_UI_PORT: "9001" }).port).toBe(9001);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  test("rejects a bad number", () => {
    expect(() => loadConfig({ WSA_UI_PORT: "80a" }, {}, ROOT)).toThrow("WSA_UI_PORT must be an integer from 1 to 65535");
    expect(() => loadConfig({}, { WSA_REPLAY_PERIOD_MS: "0" }, ROOT))
      .toThrow("WSA_REPLAY_PERIOD_MS must be an integer from 1 to 600000");
    expect(() => loadConfig({ WSA_UI_PORT: "65536" }, {}, ROOT)).toThrow("WSA_UI_PORT");
    expect(() => loadConfig({ WSA_REPLAY_PERIOD_MS: "600001" }, {}, ROOT)).toThrow("WSA_REPLAY_PERIOD_MS");
  });

  test("accepts the largest values", () => {
    const c = loadConfig({ WSA_UI_PORT: "65535", WSA_REPLAY_PERIOD_MS: "600000" }, {}, ROOT);
    expect([c.port, c.periodMs]).toEqual([65535, 600_000]);
  });
});
