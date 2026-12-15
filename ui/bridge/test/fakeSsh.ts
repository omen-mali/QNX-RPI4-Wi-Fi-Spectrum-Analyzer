import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * An `ssh` that logs its arguments and then runs script, a sh snippet that
 * sees them as "$@". first runs before the logging (a trap, say). Put path
 * first on PATH, and call remove when done.
 */
export function fakeSsh(script: string, first = "") {
  const dir = mkdtempSync(join(tmpdir(), "wsa-ui-ssh-"));
  const log = join(dir, "log");
  writeFileSync(
    join(dir, "ssh"),
    // One write per call, so calls at the same time don't interleave.
    `#!/bin/sh\n${first}\nr=; for a in "$@"; do r="$r$a\x1f"; done\nprintf '%s\\036' "$r" >> '${log}'\n${script}\n`,
  );
  chmodSync(join(dir, "ssh"), 0o755);
  return {
    dir,
    path: `${dir}${delimiter}${process.env.PATH ?? ""}`,
    /** Each call's arguments. */
    calls: (): string[][] =>
      existsSync(log)
        ? readFileSync(log, "utf8").split("\x1e").slice(0, -1).map((c) => c.split("\x1f").slice(0, -1))
        : [],
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
