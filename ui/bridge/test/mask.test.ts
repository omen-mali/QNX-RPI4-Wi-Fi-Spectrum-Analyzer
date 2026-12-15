import { describe, expect, test } from "vitest";
import type { AnalysisEvent, ApEvent, LinkEvent } from "../src/contract.ts";
import { Masker } from "../src/mask.ts";

const ap = (bssid: string, ssid: string): ApEvent => ({
  schema: 1, type: "ap", cycle: 1, bssid, ssid, freq: 2412, ch: 1, band: "2.4", dbm: -50,
  own: false, same_radio: false, same_router: false,
});

const link = (bssid: string | null, ssid: string | null): LinkEvent => ({
  schema: 1, type: "link", cycle: 1, connected: bssid !== null, wpa_state: "COMPLETED",
  bssid, ssid, freq: 2412, rssi: -50, linkspeed: 72,
});

const analysis = (excluded: string | null): AnalysisEvent => ({
  schema: 1, type: "analysis", cycle: 1, best_24_ch: 6, best_24_score: 80, best_5_ch: null,
  best_5_score: null, excluded_bssid: excluded, excluded_aps: excluded === null ? 0 : 1,
});

describe("Masker", () => {
  test("maps a BSSID to one label in any case and field", () => {
    const m = new Masker();
    expect(m.maskEvent(ap("02:00:00:00:00:06", "x"), false).bssid).toBe("AP-1");
    expect(m.maskEvent(link("02:00:00:00:00:06", "x"), false).bssid).toBe("AP-1");
    expect(m.maskEvent(analysis("02:00:00:00:00:06"), false).excluded_bssid).toBe("AP-1");
    expect(m.maskLine("bssid=02:00:00:00:00:06", false)).toBe("bssid=AP-1");
    expect(m.maskLine("bssid=02:00:00:00:0A:BC", false)).toBe("bssid=AP-2");
    expect(m.maskLine("roam to 02:00:00:00:0a:bc", false)).toBe("roam to AP-2");
  });

  test("labels a BSSID field whatever its form", () => {
    const m = new Masker();
    expect(m.maskEvent(ap("02-00-00-00-00-01", "x"), false).bssid).toBe("AP-1");
    expect(m.maskEvent(analysis("020000000002"), false).excluded_bssid).toBe("AP-2");
  });

  test("masks a MAC in any string field", () => {
    const m = new Masker();
    const e = { ...link(null, null), wpa_state: "via 02:00:00:00:00:07" };
    expect(m.maskEvent(e, false).wpa_state).toBe("via AP-1");
  });

  test("numbers in first-seen order", () => {
    const m = new Masker();
    expect(["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03", "02:00:00:00:00:01"]
      .map((b) => m.apLabel(b))).toEqual(["AP-1", "AP-2", "AP-3", "AP-1"]);
  });

  test("hides SSIDs unless shown", () => {
    const m = new Masker();
    expect(m.maskEvent(ap("02:00:00:00:00:01", "net-07"), false).ssid).toBe("net-01");
    expect(m.maskEvent(ap("02:00:00:00:00:01", "net-07"), true).ssid).toBe("net-07");
    expect(m.maskEvent(ap("02:00:00:00:00:02", ""), false).ssid).toBe("");
    expect(m.maskEvent(link(null, null), false).ssid).toBeNull();
    expect(m.maskEvent(link(null, null), false).bssid).toBeNull();
    expect(m.maskEvent(analysis(null), false).excluded_bssid).toBeNull();
  });

  test("BSSIDs stay hidden when names are shown", () => {
    const m = new Masker();
    expect(m.maskEvent(ap("02:00:00:00:00:01", "home"), true).bssid).toBe("AP-1");
    expect(m.maskEvent(analysis("02:00:00:00:00:01"), true).excluded_bssid).toBe("AP-1");
    expect(m.maskEvent(link("02:00:00:00:00:01", "home"), true))
      .toMatchObject({ bssid: "AP-1", ssid: "home" });
    expect(m.maskEvent(link("02:00:00:00:00:01", "home"), false))
      .toMatchObject({ bssid: "AP-1", ssid: "net-01" });
  });

  test("a MAC in a shown SSID is still labelled", () => {
    const m = new Masker();
    expect(m.maskEvent(ap("02:00:00:00:00:01", "02:00:00:00:00:77"), true).ssid).toBe("AP-2");
    expect(m.maskEvent(ap("02:00:00:00:00:01", "at 02:00:00:00:00:01"), true).ssid).toBe("at AP-1");
    expect(m.maskLine("ssid=02:00:00:00:00:77", true)).toBe("ssid=AP-2");
    expect(m.maskEvent(ap("02:00:00:00:00:01", "02:00:00:00:00:77"), false).ssid).toBe("net-01");
  });

  test("a MAC joined to other text is still labelled", () => {
    const m = new Masker();
    m.apLabel("02:00:00:00:00:01");
    for (const [ssid, want] of [
      ["Guest_02:00:00:00:00:01", "Guest_AP-1"],
      ["02:00:00:00:00:01_5G", "AP-1_5G"],
      ["AP02:00:00:00:00:01", "APAP-1"],
    ]) expect(m.maskEvent(ap("02:00:00:00:00:01", ssid), true).ssid, ssid).toBe(want);
    expect(m.maskLine("roam bssid_02:00:00:00:00:01", false)).toBe("roam bssid_AP-1");
  });

  test("numbering doesn't depend on the toggle", () => {
    const labels = (showNames: boolean) => {
      const m = new Masker();
      return [
        ap("02:00:00:00:00:11", "02:00:00:00:00:22"),
        ap("02:00:00:00:00:33", "b"),
        ap("02:00:00:00:00:22", "c"),
      ].map((e) => m.maskEvent(e, showNames).bssid);
    };
    expect(labels(true)).toEqual(labels(false));
  });

  test("maskEvent returns a copy", () => {
    const m = new Masker();
    const e = ap("02:00:00:00:00:01", "home");
    m.maskEvent(e, false);
    expect(e.bssid).toBe("02:00:00:00:00:01");
    expect(e.ssid).toBe("home");
  });

  test("an event with nothing to mask is still a copy", () => {
    const m = new Masker();
    const e = { schema: 1, type: "shutdown", exit_code: 0 } as const;
    const out = m.maskEvent(e, false);
    expect(out).toEqual(e);
    expect(out).not.toBe(e);
  });

  test("toggle doesn't renumber", () => {
    const m = new Masker();
    m.maskEvent(ap("02:00:00:00:00:01", "a"), false);
    m.maskEvent(ap("02:00:00:00:00:02", "b"), true);
    expect(m.maskEvent(ap("02:00:00:00:00:02", "b"), false).ssid).toBe("net-02");
  });

  test("shown names still take a number", () => {
    const m = new Masker();
    m.maskEvent(ap("02:00:00:00:00:01", "a"), false);
    m.maskEvent(ap("02:00:00:00:00:02", "b"), true);
    m.maskEvent(ap("02:00:00:00:00:03", ""), false);
    expect(m.maskEvent(ap("02:00:00:00:00:04", "c"), false).ssid).toBe("net-03");
    expect(m.maskEvent(ap("02:00:00:00:00:02", "b"), false).ssid).toBe("net-02");
  });

  test("events and stderr share one numbering", () => {
    const m = new Masker();
    m.maskEvent(ap("02:00:00:00:00:0a", "a"), false);
    expect(m.maskLine("bssid=02:00:00:00:00:0b", false)).toBe("bssid=AP-2");
    expect(m.maskLine("ssid=b", false)).toBe("ssid=net-02");
    expect(m.maskEvent(ap("02:00:00:00:00:0B", "b"), false)).toMatchObject({ bssid: "AP-2", ssid: "net-02" });
    expect(m.maskLine('CTRL-EVENT-SSID-REENABLED ssid="a" at 02:00:00:00:00:0a', false))
      .toBe('CTRL-EVENT-SSID-REENABLED ssid="net-01" at AP-1');
  });

  test("masks stderr lines like anonymize.py log", () => {
    const m = new Masker();
    expect(m.maskLine("ssid=home", false)).toBe("ssid=net-01");
    expect(m.maskLine("address=02:00:00:00:00:01", false)).toBe("address=AP-1");
    expect(m.maskLine("p2p_device_address=garbage", false)).toBe("p2p_device_address=<hidden>");
    expect(m.maskLine("ip_address=192.0.2.5", false)).toBeNull();
    expect(m.maskLine("uuid=12345678-aaaa-bbbb-cccc-0123456789ab", false)).toBe("uuid=<hidden>");
    expect(m.maskLine('<3>CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid="ho\\"me" auth_failures=1', false))
      .toBe('<3>CTRL-EVENT-SSID-TEMP-DISABLED id=0 ssid="net-02" auth_failures=1');
    expect(m.maskLine("Trying to associate with SSID 'home'", false))
      .toBe("Trying to associate with SSID 'net-01'");
    expect(m.maskLine("previous-ssid='work'", false)).toBe("previous-ssid='net-03'");
    expect(m.maskLine("[INF] scan done: 02:00:00:00:00:09 -48 dBm", false))
      .toBe("[INF] scan done: AP-2 -48 dBm");
  });

  test("a single-quoted SSID runs to the last quote", () => {
    const m = new Masker();
    expect(m.maskLine("Trying to associate with SSID 'Lab's West' freq=2412", false))
      .toBe("Trying to associate with SSID 'net-01' freq=2412");
  });

  test("masks every MAC and quoted SSID on a line", () => {
    const m = new Masker();
    expect(m.maskLine('from 02:00:00:00:00:01 to 02:00:00:00:00:02: ssid="a" then ssid="b"', false))
      .toBe('from AP-1 to AP-2: ssid="net-01" then ssid="net-02"');
  });

  test("a trailing CR doesn't bypass the key rules", () => {
    const m = new Masker();
    expect(m.maskLine("ssid=home\r", false)).toBe("ssid=net-01\r");
    expect(m.maskLine("uuid=12345678-aaaa-bbbb-cccc-0123456789ab\r", false)).toBe("uuid=<hidden>\r");
    expect(m.maskLine("ip_address=192.0.2.5\r", false)).toBeNull();
    expect(m.maskLine("ssid=home", false)).toBe("ssid=net-01");
  });

  test("stderr names follow the toggle", () => {
    const m = new Masker();
    expect(m.maskLine("ssid=home", true)).toBe("ssid=home");
    expect(m.maskLine("SSID 'home' via 02:00:00:00:00:01", true)).toBe("SSID 'home' via AP-1");
    expect(m.maskLine("ssid=home", false)).toBe("ssid=net-01");
  });
});
