import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Config } from "../src/config.ts";
import { piSettings } from "../src/pi.ts";

let dirs: string[] = [];
// The user's own settings file must never be read here.
beforeEach(() => {
  for (const k of ["WSA_LOCAL_ENV", "WSA_PI", "WSA_IFACE", "WSA_COUNTRY", "BASH_ENV"]) vi.stubEnv(k, undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "wsa-ui-pi-"));
  dirs.push(d);
  return d;
}

function checkout(localEnv?: string): string {
  const repo = join(tempDir(), `an "analyzer" checkout's copy`);
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(new URL("./local-env.sh", import.meta.url), join(repo, "scripts", "local-env.sh"));
  if (localEnv !== undefined) writeFileSync(join(repo, "local.env"), localEnv);
  return repo;
}

const config = (c: Partial<Config> = {}): Config => ({
  port: 8787,
  replayFile: "/x.jsonl",
  periodMs: undefined,
  repo: undefined,
  pi: undefined,
  iface: undefined,
  country: undefined,
  ...c,
});

const FULL = "WSA_PI=me@192.0.2.9\nWSA_IFACE=wlan1\nWSA_COUNTRY=de\n";

describe("piSettings", () => {
  test("falls back to the defaults", () => {
    expect(piSettings(config())).toEqual({
      pi: { target: "qnxuser@qnxpi.local", iface: "bcm0", country: "" },
      configured: false,
    });
  });

  test("takes what the UI leaves out from the checkout's local.env", () => {
    expect(piSettings(config({ repo: checkout(FULL) }))).toEqual({
      pi: { target: "me@192.0.2.9", iface: "wlan1", country: "de" },
      configured: true,
    });
  });

  test("the UI's settings win over the checkout's", () => {
    const c = config({ repo: checkout(FULL), pi: "ui@192.0.2.2", country: "US" });
    expect(piSettings(c).pi).toEqual({ target: "ui@192.0.2.2", iface: "wlan1", country: "US" });
    const iface = config({ repo: checkout(FULL), iface: "wlan2" });
    expect(piSettings(iface).pi).toEqual({ target: "me@192.0.2.9", iface: "wlan2", country: "de" });
  });

  test("a checkout without local.env gives the defaults", () => {
    expect(piSettings(config({ repo: checkout() }))).toEqual(piSettings(config()));
  });

  test("WSA_LOCAL_ENV names the checkout's settings file", () => {
    const file = join(tempDir(), "elsewhere.env");
    writeFileSync(file, "WSA_PI=other@192.0.2.3\n");
    const repo = checkout(FULL);
    vi.stubEnv("WSA_LOCAL_ENV", file);
    expect(piSettings(config({ repo })).pi.target).toBe("other@192.0.2.3");
    vi.stubEnv("WSA_LOCAL_ENV", join(tempDir(), "missing.env"));
    expect(() => piSettings(config({ repo }))).toThrow(/WSA_LOCAL_ENV/);
  });

  test("local.env sees the environment, as the analyzer's scripts do", () => {
    vi.stubEnv("WSA_TEST_USER", "alice");
    const repo = checkout('WSA_PI="$WSA_TEST_USER@192.0.2.4"\n');
    expect(piSettings(config({ repo })).pi.target).toBe("alice@192.0.2.4");
  });

  test("a BASH_ENV startup file is left out", () => {
    const hook = join(tempDir(), "hook.sh");
    writeFileSync(hook, `echo banner\nexport WSA_LOCAL_ENV=${join(tempDir(), "canary.env")}\n`);
    vi.stubEnv("BASH_ENV", hook);
    expect(piSettings(config({ repo: checkout(FULL) })).pi.target).toBe("me@192.0.2.9");
  });

  test("what local.env prints isn't taken for a setting", () => {
    const repo = checkout("echo hello\nprintf partial\nWSA_PI=me@192.0.2.6\n");
    expect(piSettings(config({ repo })).pi.target).toBe("me@192.0.2.6");
  });

  test("a bad value in the checkout doesn't matter when the UI's wins", () => {
    const repo = checkout("WSA_IFACE='a;b'\nWSA_COUNTRY=CAN\n");
    const c = config({ repo, iface: "wlan1", country: "US" });
    expect(piSettings(c).pi).toEqual({ target: "qnxuser@qnxpi.local", iface: "wlan1", country: "US" });
  });

  test("configured is false only when the fallback target is used", () => {
    expect(piSettings(config({ repo: checkout("WSA_IFACE=wlan1\n") })).configured).toBe(false);
    expect(piSettings(config({ pi: "me@192.0.2.5" })).configured).toBe(true);
  });

  test.each([
    [{ pi: "-oProxyCommand=x" }, "WSA_PI"],
    [{ pi: "qnxpi.local" }, "WSA_PI"],
    [{ pi: "me@-x" }, "WSA_PI"],
    [{ iface: "a;b" }, "WSA_IFACE"],
    [{ iface: "a".repeat(16) }, "WSA_IFACE"],
    [{ country: "CAN" }, "WSA_COUNTRY"],
    [{ country: "99" }, "WSA_COUNTRY"],
    [{ country: "U1" }, "WSA_COUNTRY"],
  ])("refuses %o, naming %s", (bad, name) => {
    expect(() => piSettings(config(bad))).toThrow(name);
  });

  test("accepts the world domain", () => {
    expect(piSettings(config({ country: "00" })).pi.country).toBe("00");
  });

  test("a bad value from the checkout is refused, saying where it came from", () => {
    expect(() => piSettings(config({ repo: checkout("WSA_IFACE='a;b'\n") }))).toThrow(
      "WSA_IFACE in the analyzer's settings must be",
    );
    expect(() => piSettings(config({ repo: checkout("WSA_PI=-oProxyCommand=x\n") }))).toThrow(
      "WSA_PI in the analyzer's settings must be",
    );
  });

  test("a refused target isn't repeated in the message", () => {
    expect(() => piSettings(config({ pi: "x;secret@host" }))).toThrow(/^(?!.*secret)/s);
  });

  test("a WSA_REPO that isn't an analyzer checkout is named", () => {
    expect(() => piSettings(config({ repo: tempDir() }))).toThrow(/WSA_REPO/);
  });
});
