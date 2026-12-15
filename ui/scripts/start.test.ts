import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const START = fileURLToPath(new URL("./start.ts", import.meta.url));
let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "wsa-ui-bin-"));
});
afterEach(() => rmSync(bin, { recursive: true }));

// PATH holds only bin, so npm is the stub in it, or missing.
const run = (env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [START], { env: { PATH: bin, WSA_UI_NO_OPEN: "1", ...env }, encoding: "utf8", timeout: 4000 });

test("a failed build stops npm start before the bridge", () => {
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 3\n");
  chmodSync(join(bin, "npm"), 0o755);
  const r = run();
  expect(r.status).toBe(3);
  expect(r.stdout).not.toContain("wsa-ui bridge");
});

test("says so when npm can't run", () => {
  const r = run();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("npm run build didn't start");
});

test("checks the settings before building", () => {
  writeFileSync(join(bin, "npm"), "#!/bin/sh\necho built\n");
  chmodSync(join(bin, "npm"), 0o755);
  const r = run({ WSA_UI_PORT: "80a" });
  expect(r.status).toBe(1);
  expect(r.stdout).not.toContain("built");
  expect(r.stderr.trim()).toBe("wsa-ui: WSA_UI_PORT must be an integer from 1 to 65535");
});
