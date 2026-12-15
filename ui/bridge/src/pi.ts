import { spawnSync } from "node:child_process";
import type { Config } from "./config.ts";

export type Pi = { target: string; iface: string; country: string };

type Settings = { pi?: string; iface?: string; country?: string };

const FALLBACK_TARGET = "qnxuser@qnxpi.local";
// Each value ends up on a command line, local or on the Pi.
const RULES = {
  WSA_PI: [/^[A-Za-z0-9._-]+@[A-Za-z0-9][A-Za-z0-9._:-]*$/, "user@host, with letters, digits, '.', '_' and '-' (and ':' in the host)"],
  WSA_IFACE: [/^[A-Za-z0-9._-]{1,15}$/, "up to 15 letters, digits, '.', '_' or '-'"],
  WSA_COUNTRY: [/^([A-Za-z]{2}|00)?$/, "two letters, or 00 for the world domain"],
} as const;

// The checkout's own loader decides which file it reads. What local.env
// prints goes to stderr, so stdout carries only the values.
const READ_CHECKOUT =
  'REPO=$1; . "$REPO/scripts/local-env.sh" && wsa_load_local_env >&2 && ' +
  'printf "%s\\0" "${WSA_PI:-}" "${WSA_IFACE:-}" "${WSA_COUNTRY:-}"';

// In the environment the analyzer's scripts run in. A UI value bash sees there
// is one piSettings has already taken. BASH_ENV is left out, as its startup
// file would run first and could print or pick another settings file.
function checkout(repo: string): Settings {
  const env = { ...process.env, BASH_ENV: undefined };
  const r = spawnSync("bash", ["-c", READ_CHECKOUT, "wsa-ui", repo], { encoding: "utf8", env, timeout: 10_000 });
  if (r.status !== 0) {
    const said = (r.stderr ?? "").trim().split("\n").at(-1)?.replace(/^error: /, "");
    throw new Error(`the analyzer's settings from WSA_REPO: ${said || "local-env.sh failed"}`);
  }
  const [pi, iface, country] = r.stdout.split("\0");
  return { pi: pi || undefined, iface: iface || undefined, country: country || undefined };
}

type Name = keyof typeof RULES;

// Only the value used is checked, so a bad one the UI overrides doesn't matter.
function pick(name: Name, ui: string | undefined, repo: string | undefined, fallback: string): string {
  const [value, where] = ui !== undefined ? [ui, ""] : repo !== undefined ? [repo, " in the analyzer's settings"] : [fallback, ""];
  const [re, what] = RULES[name];
  if (!re.test(value)) throw new Error(`${name}${where} must be ${what}`);
  return value;
}

/**
 * Each value from the UI's settings, else the analyzer checkout's, else the
 * fallback. configured is false when the target is the fallback's.
 */
export function piSettings(config: Config): { pi: Pi; configured: boolean } {
  const missing = config.pi === undefined || config.iface === undefined || config.country === undefined;
  const fromRepo = config.repo !== undefined && missing ? checkout(config.repo) : {};
  return {
    pi: {
      target: pick("WSA_PI", config.pi, fromRepo.pi, FALLBACK_TARGET),
      iface: pick("WSA_IFACE", config.iface, fromRepo.iface, "bcm0"),
      country: pick("WSA_COUNTRY", config.country, fromRepo.country, ""),
    },
    configured: (config.pi ?? fromRepo.pi) !== undefined,
  };
}
