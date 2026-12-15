import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { configOrExit } from "../bridge/src/config.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

configOrExit(ROOT); // before the build, whose output would bury the message

const build = spawnSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
if (build.error) console.error(`npm run build didn't start: ${build.error.message}`);
if (build.status !== 0) process.exit(build.status ?? 1);

// After the build, since main.ts looks for web/dist when it loads.
const { bridge } = await import("../bridge/src/main.ts");
if (process.platform === "darwin" && process.env.WSA_UI_NO_OPEN !== "1") {
  const failed = () => console.error(`couldn't open the browser, go to ${bridge.url}`);
  spawn("open", [bridge.url], { stdio: "ignore" })
    .on("error", failed)
    .on("exit", (code) => code !== 0 && failed());
}
