import { createServer as createTcp, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { createServer, type ViteDevServer } from "vite";
import WebSocket from "ws";
import { startServer, type Bridge } from "../../bridge/src/server.ts";

let bridge: Bridge | undefined;
let vite: ViteDevServer | undefined;
afterEach(async () => {
  await vite?.close();
  await bridge?.close();
  vi.unstubAllEnvs();
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createTcp().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

// "hello", or the refusal's message.
const dial = (port: number, origin: string | undefined, host = `127.0.0.1:${port}`) =>
  new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin, headers: { host } });
    ws.on("message", (d) => {
      resolve((JSON.parse(String(d)) as { t: string }[])[0]!.t);
      ws.terminate();
    });
    ws.on("error", (e) => resolve(e.message));
  });

test("the dev proxy lets in only the dev page", async () => {
  bridge = await startServer({ port: 0, mode: "replay", staticDir: null, sources: {} });
  // Zero-padded: the bridge reads it as a number, and the proxy must agree.
  vi.stubEnv("WSA_UI_PORT", `0${new URL(bridge.url).port}`);
  const port = await freePort();
  vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    logLevel: "silent",
    server: { host: "127.0.0.1", port, strictPort: true },
  });
  await vite.listen();

  expect((await fetch(`http://127.0.0.1:${port}/`)).headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(await dial(port, `http://127.0.0.1:${port}`)).toBe("hello");
  for (const [origin, host] of [
    ["http://evil.example"],
    [`http://127.0.0.1:${port + 1}`],
    [undefined],
    [`http://evil.example:${port}`, `evil.example:${port}`],
  ]) expect(await dial(port, origin, host), `${origin} ${host}`).toContain("403");
});
