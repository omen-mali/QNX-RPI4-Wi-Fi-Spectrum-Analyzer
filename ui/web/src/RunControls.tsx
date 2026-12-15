import type { UiState } from "./state.ts";

const BUSY = { starting: "Starting", stopping: "Stopping" } as const;

export function RunControls({ state, onStart, onStop }: { state: UiState; onStart: () => void; onStop: () => void }) {
  const { mode, run, conn } = state;
  if (mode !== "live") return null;
  const off = conn !== "open";
  if (run === "idle") {
    return <button type="button" className="btn btn-primary" disabled={off} onClick={onStart}>Start</button>;
  }
  if (run === "running") {
    return <button type="button" className="btn btn-secondary" disabled={off} onClick={onStop}>Stop</button>;
  }
  return <button type="button" className="btn btn-secondary" disabled>{BUSY[run]}</button>;
}
