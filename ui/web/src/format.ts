import type { AnalyzerEvent, LinkEvent } from "../../bridge/src/contract.ts";

// Labels fill 6 columns, so the values of the common events line up.
const row = (label: string, ...parts: (string | null)[]): string =>
  (label + "  ").padEnd(6) + parts.filter((p) => p !== null).join("  ");

const name = (ssid: string) => (ssid === "" ? "<hidden>" : ssid);
const band = (ch: number | null, score: number | null) =>
  ch === null || score === null ? "-" : `ch${ch} (${score.toFixed(1)})`;

export function channelOf(freq: number): number {
  if (freq === 2484) return 14;
  return freq < 5000 ? (freq - 2407) / 5 : (freq - 5000) / 5;
}

/** "net-05 ch11 -65 dbm", without the parts the link doesn't report. */
export function linkParts(e: LinkEvent): string[] {
  return [
    e.ssid === null ? null : name(e.ssid),
    e.freq === null ? null : `ch${channelOf(e.freq)}`,
    e.rssi === null ? null : `${e.rssi} dbm`,
  ].filter((p) => p !== null);
}

export function formatEvent(e: AnalyzerEvent): string {
  switch (e.type) {
    case "start": return row("start", `v${e.version}`, e.iface, e.country, `${e.period_ms} ms`);
    case "scan": return row("scan", `#${e.cycle}`, `${e.ap_count} aps`, `${e.scan_ms} ms`, e.truncated ? "truncated" : null);
    case "ap": return row("ap", e.bssid, name(e.ssid), `ch${e.ch}`, `${e.dbm} dbm`);
    case "link":
      return e.connected
        ? row("link", e.bssid, ...linkParts(e), e.linkspeed === null ? null : `${e.linkspeed} mbit/s`)
        : row("link", "not connected", e.wpa_state);
    case "channel": return row("chan", `ch${e.ch}`, `${e.aps} aps`, `score ${e.score.toFixed(1)}`);
    case "analysis": return row("best", `2.4: ${band(e.best_24_ch, e.best_24_score)}`, `5: ${band(e.best_5_ch, e.best_5_score)}`);
    case "scan_failed": return row("fail", `#${e.cycle}`, e.reason);
    case "overrun": return row("overrun", `skipped ${e.skipped}`, `total ${e.total}`);
    case "dropped": return row("dropped", `count ${e.count}`);
    case "shutdown": return row("shutdown", `exit ${e.exit_code}`);
  }
}
