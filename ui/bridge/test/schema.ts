// The analyzer's docs/jsonl.schema.json, pinned in fixtures/jsonl, against contract.ts.
import { readFileSync } from "node:fs";
import type { KEYS, KeySpec, Kind } from "../src/contract.ts";

export type Schema = {
  $defs: Record<string, { properties: Record<string, object>; required: string[] }>;
};

type Keys = typeof KEYS;

const TYPE = { int: "integer", num: "number", str: "string", bool: "boolean" } as const;

export const loadSchema = (path: string | URL): Schema =>
  JSON.parse(readFileSync(path, "utf8")) as Schema;

const schemaNumbers = (schema: Schema): Set<unknown> =>
  new Set(Object.values(schema.$defs).map((d) => (d.properties.schema as { const?: unknown }).const));

type Def = Schema["$defs"][string];

// Not slice(2): JavaScript lists integer-like names before the others.
const INDEX = /^(0|[1-9][0-9]*)$/;
const payloadKeys = (def: Def): string[] => Object.keys(def.properties).filter((k) => k !== "schema" && k !== "type");

/** parseLine finds an event by its type, and skips one without schema or type. */
const headerProblems = (name: string, def: Def): string[] => {
  const out: string[] = [];
  if (JSON.stringify(def.properties.type) !== JSON.stringify({ const: name })) {
    out.push(`${name}.type: the schema has ${JSON.stringify(def.properties.type)}`);
  }
  for (const k of ["schema", "type"]) if (!def.required.includes(k)) out.push(`${name}.${k}: optional in the schema`);
  return out;
};

const valueSchema = (kind: Kind, nullable: boolean): object =>
  kind === "band"
    ? { enum: nullable ? ["2.4", "5", null] : ["2.4", "5"] }
    : { type: nullable ? [TYPE[kind], "null"] : TYPE[kind] };

/** Where KEYS and a schema disagree. Each problem names the event, and the key when there is one. */
export function parityProblems(keys: Keys, schemaNumber: number, schema: Schema): string[] {
  const out: string[] = [];
  const defs = schema.$defs;
  const numbers = schemaNumbers(schema);
  if (numbers.size !== 1 || !numbers.has(schemaNumber)) {
    out.push(`schema: the schema is ${[...numbers].join(", ")}, contract.ts reads ${schemaNumber}`);
  }
  for (const name of Object.keys(keys)) {
    if (!Object.hasOwn(defs, name)) out.push(`${name}: event type in contract.ts, not in the schema`);
  }
  for (const [name, def] of Object.entries(defs)) {
    if (!Object.hasOwn(keys, name)) {
      out.push(`${name}: event type in the schema, not in contract.ts`);
      continue;
    }
    out.push(...headerProblems(name, def));
    const named = Object.keys(def.properties).filter((k) => !INDEX.test(k));
    if (named[0] !== "schema" || named[1] !== "type") out.push(`${name}.schema: schema and type must come first`);
    for (const k of payloadKeys(def)) {
      if (INDEX.test(k)) out.push(`${name}.${k}: a numeric-looking name loses its written order in JavaScript`);
    }
    const specs = keys[name as keyof Keys] as readonly KeySpec[];
    const ours = specs.map(([k]) => k);
    for (const k of new Set(ours.filter((k, n) => ours.indexOf(k) !== n))) {
      out.push(`${name}.${k}: listed twice in contract.ts`);
    }
    const theirs = payloadKeys(def);
    for (const k of ours) if (!theirs.includes(k)) out.push(`${name}.${k}: in contract.ts, not in the schema`);
    for (const k of theirs) if (!ours.includes(k)) out.push(`${name}.${k}: in the schema, not in contract.ts`);
    if (ours.length === theirs.length && ours.every((k) => theirs.includes(k))) {
      const i = ours.findIndex((k, n) => theirs[n] !== k);
      const key = ours[i];
      if (key !== undefined) {
        out.push(`${name}.${key}: position ${i} in contract.ts, ${theirs.indexOf(key)} in the schema`);
      }
    }
    for (const [key, kind, mark] of specs) {
      const value = def.properties[key];
      if (value === undefined) continue;
      // The two marks are separate: true accepts null, "added" accepts a missing key.
      const has = JSON.stringify(value);
      const says = JSON.stringify(valueSchema(kind, mark === true));
      if (has !== says) {
        out.push(`${name}.${key}: the schema has ${has}, contract.ts ${says}`);
      }
      if (!def.required.includes(key) && mark !== "added") {
        out.push(`${name}.${key}: optional in the schema, so contract.ts must mark it "added"`);
      }
    }
  }
  return out;
}

/** Breaks between contract.ts and a newer schema, and what it adds that contract.ts doesn't read. */
export function devProblems(
  keys: Keys, schemaNumber: number, dev: Schema,
): { problems: string[]; news: string[] } {
  const problems: string[] = [];
  const news: string[] = [];
  const numbers = schemaNumbers(dev);
  if (numbers.size !== 1 || !numbers.has(schemaNumber)) {
    problems.push(`schema: analyzer dev is on schema ${[...numbers].join(", ")}: the UI needs a reader for it before that release`);
  }
  for (const name of Object.keys(keys)) {
    if (!Object.hasOwn(dev.$defs, name)) problems.push(`${name}: event type missing in dev`);
  }
  for (const [name, def] of Object.entries(dev.$defs)) {
    if (!Object.hasOwn(keys, name)) {
      news.push(`${name}: new event type`);
      continue;
    }
    problems.push(...headerProblems(name, def));
    const specs = keys[name as keyof Keys] as readonly KeySpec[];
    const ours = specs.map(([k]) => k);
    for (const k of payloadKeys(def)) if (!ours.includes(k)) news.push(`${name}.${k}: new key`);
    for (const [key, kind, mark] of specs) {
      const value = def.properties[key];
      if (value === undefined) {
        problems.push(`${name}.${key}: missing in dev`);
        continue;
      }
      const has = JSON.stringify(value);
      const [strict, nullable] = [JSON.stringify(valueSchema(kind, false)), JSON.stringify(valueSchema(kind, true))];
      // A key contract.ts lets be null may become non-null: the reader still accepts it.
      if (has === nullable && mark !== true) problems.push(`${name}.${key}: nullable in dev, not true in contract.ts`);
      else if (has !== strict && has !== nullable) problems.push(`${name}.${key}: dev has ${has}`);
      if (!def.required.includes(key) && mark !== "added") {
        problems.push(`${name}.${key}: optional in dev, not "added" in contract.ts`);
      }
    }
  }
  return { problems, news };
}
