import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { allowedOrigins, readConfig } from "../bridge/src/config.ts";

const { port } = readConfig(fileURLToPath(new URL("..", import.meta.url)));
const [BRIDGE_ORIGIN = ""] = allowedOrigins(port);
const DEV_HOST = /^(localhost|127\.0\.0\.1):\d+$/;

export default defineConfig({
  plugins: [react()],
  server: {
    // As the bridge's own pages: no other page can frame this one and click its buttons.
    headers: { "content-security-policy": "frame-ancestors 'none'" },
    proxy: {
      "/ws": {
        target: `ws://127.0.0.1:${port}`,
        ws: true,
        // The bridge takes only its own page's Origin, so the dev page's is
        // rewritten. Any other one goes through as it is and gets refused.
        configure: (proxy) => {
          proxy.on("proxyReqWs", (proxyReq, req) => {
            const { host = "", origin } = req.headers;
            if (DEV_HOST.test(host) && origin === `http://${host}`) proxyReq.setHeader("origin", BRIDGE_ORIGIN);
          });
        },
      },
    },
  },
});
