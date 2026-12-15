import { EventView } from "./EventView.tsx";
import { RunControls } from "./RunControls.tsx";
import { StatusBar } from "./StatusBar.tsx";
import { useBridge } from "./useBridge.ts";

export function App() {
  const [state, send] = useBridge();
  return (
    <>
      <StatusBar state={state} onShowNames={(on) => send({ t: "showNames", on })}
        onMode={(mode) => send({ t: "mode", mode })} />
      <main className="container page">
        <div className="section-head">
          <div>
            <p className="kicker"><span className="slashes">//</span> 01 · Events</p>
            <h1 className="section-title">Analyzer output</h1>
          </div>
          <RunControls state={state} onStart={() => send({ t: "start" })} onStop={() => send({ t: "stop" })} />
        </div>
        <EventView key={state.mode} state={state} />
      </main>
    </>
  );
}
