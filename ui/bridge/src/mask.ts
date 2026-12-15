// BSSIDs never leave the bridge raw, and SSIDs only when names are shown. The
// stderr rules follow the analyzer's scripts/anonymize.py (log mode), so a
// capture and the live view mask alike.

import type { AnalyzerEvent } from "./contract.ts";

// Unanchored, unlike anonymize.py's, so a MAC joined to other text
// (Guest_<mac>) is labelled too. It hides more, never less.
const MAC_RE = /[0-9a-f]{2}(?::[0-9a-f]{2}){5}/gi;
const WHOLE_MAC_RE = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/i;
const KEY_RE = /^(ssid|bssid|address|p2p_device_address|uuid)=(.*)$/s;
// A double-quoted name ends at the first unescaped '"', a single-quoted one at
// the last "'" on the line, as wpa_supplicant escapes '"' but not "'".
const INLINE_SSID_RE = /(\bssid[ =])(?:"((?:[^"\\]|\\.)*)"|'(.*)')/gi;
const HIDDEN = "<hidden>";

function firstSeen(table: Map<string, number>, key: string): number {
  let n = table.get(key);
  if (n === undefined) {
    n = table.size + 1;
    table.set(key, n);
  }
  return n;
}

export class Masker {
  private readonly aps = new Map<string, number>();
  private readonly ssids = new Map<string, number>();

  apLabel(bssid: string): string {
    return `AP-${firstSeen(this.aps, bssid.toLowerCase())}`;
  }

  ssidLabel(ssid: string): string {
    return ssid === "" ? "" : `net-${String(firstSeen(this.ssids, ssid)).padStart(2, "0")}`;
  }

  // BSSID fields are labelled whatever their form. Other strings are swept for
  // MACs too, so a field added in a later schema-1 release can't leak one.
  maskEvent<T extends AnalyzerEvent>(e: T, showNames: boolean): T {
    const out: Record<string, unknown> = { ...e };
    for (const [key, v] of Object.entries(out)) {
      if (typeof v !== "string") continue;
      if (key === "bssid" || key === "excluded_bssid") out[key] = this.apLabel(v);
      else if (key === "ssid") out[key] = this.name(v, showNames);
      else out[key] = this.macs(v);
    }
    return out as T;
  }

  maskLine(line: string, showNames: boolean): string | null {
    // anonymize.py splits off each line's ending first. Here a CRLF line keeps
    // its CR, which must not end up in the value or the label key.
    const cr = line.endsWith("\r") ? "\r" : "";
    const masked = this.maskBody(cr ? line.slice(0, -1) : line, showNames);
    return masked === null ? null : masked + cr;
  }

  private maskBody(line: string, showNames: boolean): string | null {
    if (line.startsWith("ip_address=")) return null;
    const kv = KEY_RE.exec(line);
    if (kv) {
      const [, key, value] = kv;
      if (key === "ssid") return `ssid=${this.name(value, showNames)}`;
      if (key === "uuid") return `uuid=${HIDDEN}`;
      return `${key}=${WHOLE_MAC_RE.test(value) ? this.apLabel(value) : HIDDEN}`;
    }
    const named = line.replace(INLINE_SSID_RE, (_m, pre: string, dq?: string, sq?: string) => {
      const q = dq === undefined ? "'" : '"';
      return pre + q + this.name(dq ?? sq ?? "", showNames) + q;
    });
    return this.macs(named);
  }

  macs(text: string): string {
    return text.replace(MAC_RE, (mac) => this.apLabel(mac));
  }

  // Numbers the name and labels its MACs whether or not it's shown, so the
  // toggle never changes numbering. An AP can use its own BSSID as its SSID.
  private name(raw: string, showNames: boolean): string {
    const label = this.ssidLabel(raw);
    const shown = this.macs(raw);
    return showNames ? shown : label;
  }
}
