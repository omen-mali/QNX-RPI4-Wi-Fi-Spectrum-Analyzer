// node bridge/test/dev-schema.ts <schema.json>: checks contract.ts against the analyzer's newer
// schema. Exits 0 when the UI reads it, 1 on a break, and 2 when it couldn't check.
import { randomUUID } from "node:crypto";
import { KEYS, SCHEMA } from "../src/contract.ts";
import { devProblems, loadSchema } from "./schema.ts";

// Text comes from the fetched schema, and the runner obeys ::cmd:: at a line start and ##[cmd]
// anywhere, so everything goes to stdout between stop-commands and its resume token.
const oneLine = (s: string): string => s.replace(/[\r\n]+/g, " ");
const say = (line: string): void => console.log(oneLine(line));

function check(path: string | undefined): number {
  if (path === undefined) {
    say("dev-schema: usage: node bridge/test/dev-schema.ts <schema.json>");
    return 2;
  }
  let result: ReturnType<typeof devProblems>;
  try {
    result = devProblems(KEYS, SCHEMA, loadSchema(path));
  } catch (e) {
    say(`dev-schema: can't check ${path}: ${(e as Error).message}`);
    return 2;
  }
  for (const n of result.news) say(`new: ${n}`);
  for (const p of result.problems) say(`break: ${p}`);
  say(result.problems.length ? `${result.problems.length} breaks` : "contract.ts reads it");
  return result.problems.length ? 1 : 0;
}

const token = process.env.GITHUB_ACTIONS === "true" ? randomUUID() : undefined;
if (token) console.log(`::stop-commands::${token}`);
const code = check(process.argv[2]);
if (token) console.log(`::${token}::`);
process.exitCode = code;
