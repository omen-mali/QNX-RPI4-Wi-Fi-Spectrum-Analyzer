import { Fragment, type ReactNode } from "react";
import type { Mode } from "../../bridge/src/protocol.ts";
import { linkParts } from "./format.ts";
import { analyzerVersion, type UiState } from "./state.ts";

const CONN = {
  connecting: "connecting to the bridge",
  open: "bridge connected",
  closed: "bridge disconnected",
};
const MODES: Mode[] = ["live", "replay"];

function piStatus({ link }: UiState): string {
  if (link === null) return "pi link unknown";
  if (!link.connected) return "pi not connected";
  const parts = linkParts(link);
  return parts.length > 0 ? `pi on ${parts.join(" ")}` : "pi connected";
}

function piReach({ mode, pi }: UiState): ReactNode {
  if (mode !== "live" || pi === null) return null;
  if (!pi.online) return <span className="bad">pi offline</span>;
  return pi.latencyMs === null ? "pi online" : `pi online ${pi.latencyMs} ms`;
}

export function StatusBar({ state, onShowNames, onMode }: {
  state: UiState;
  onShowNames: (on: boolean) => void;
  onMode: (mode: Mode) => void;
}) {
  const open = state.conn === "open";
  const version = analyzerVersion(state);
  // Once the bridge is gone, the rest is stale.
  const items = open
    ? [piReach(state), piStatus(state), version === null ? "version unknown" : `v${version}`,
        state.cycle === null ? null : `cycle #${state.cycle}`].filter((i) => i !== null)
    : [];
  return (
    <header className="container status">
      <div className="nav-bar">
        <p className="meta status-items">
          <span className="status-conn" role="status">{CONN[state.conn]}</span>
          {items.map((i, k) => <Fragment key={k}> · {i}</Fragment>)}
        </p>
        {state.mode !== null && MODES.map((m) => (
          <button key={m} type="button" className={m === state.mode ? "pill pill-solid" : "pill"}
            aria-pressed={m === state.mode} disabled={!open} onClick={() => onMode(m)}>
            {m}
          </button>
        ))}
        <span className="status-break" aria-hidden="true" />
        <button type="button" className="pill" disabled={!open}
          onClick={() => onShowNames(!state.showNames)}>
          {state.showNames ? "hide names" : "show names"}
        </button>
      </div>
    </header>
  );
}
