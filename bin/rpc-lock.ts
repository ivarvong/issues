// Expand in one deploy, use in the next. A Durable Object keeps running the code it has for up to five minutes
// after a deploy, so a caller from the new deploy reaches objects from the old one: whatever the new callers
// call must already be on the objects that are out there. rpc.lock records the wire surface that is out there
// (written by bin/ship.sh after each deploy, with the time), and this check refuses a deploy whose callers use
// anything that is not in it, or that was first deployed less than SKEW_MS ago.
//
//   node bin/rpc-lock.ts                check the working tree against rpc.lock
//   node bin/rpc-lock.ts --write        record the working tree's surface as deployed now (ship.sh, after a deploy)
//   options: --root <dir> (a tree to read instead of .)   --lock <file>   --baseline (with --write: as if deployed long ago)
//
// The surface, one item each:
//   Class.method          a public method of a Durable Object class in src/do (its base class's included)
//   Object#kind           a message kind of a protocol (an exported `Protocol` in src/core): library-based objects
//   Object#kind.field     a field of that kind
// A use, found by reading the callers' source (src, without src/core and src/rpc; never the class's own file):
//   of Class.method       `.method(` anywhere in a caller
//   of Object#kind        `t: "kind"` in a caller that names the protocol
//   of the wire method    a caller that names the protocol at all
// docs/rpc.md says what this can and cannot catch.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { anything, int, json, object, record, str } from "../src/core/decode.ts";
import { andThen, getOr, lookup, option } from "../src/core/option.ts";

// The platform holds a code update back from an active object for up to 300 s by default; the rest is margin.
const SKEW_MS = 330_000;
const WIRE_METHOD = "rpc";
// Handlers the runtime calls, not callers.
const NOT_RPC = ["constructor", "alarm", "fetch", "webSocketMessage", "webSocketClose", "webSocketError"];

const argv = process.argv.slice(2);
const argument = (name: string, fallback: string): string => (argv.includes(`--${name}`) ? getOr(option(argv[argv.indexOf(`--${name}`) + 1]), fallback) : fallback);
const root = resolve(argument("root", "."));
const lockFile = resolve(argument("lock", "rpc.lock"));

type Source = Readonly<{ file: string; text: string }>;
const sourcesIn = (directory: string): readonly Source[] =>
  existsSync(join(root, directory))
    ? readdirSync(join(root, directory), { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .toSorted()
        .map((name) => ({ file: join(directory, name), text: readFileSync(join(root, directory, name), "utf8") }))
    : [];

// ---- the surface -----------------------------------------------------------------------------------------
type Class = Readonly<{ name: string; parent: string; abstract: boolean; file: string; methods: readonly string[] }>;
const classes: readonly Class[] = sourcesIn("src/do").flatMap(({ file, text }) =>
  [...text.matchAll(/^export (abstract )?class (\w+) extends (\w+)/gm)].map((found) => ({
    name: getOr(option(found[2]), ""),
    parent: getOr(option(found[3]), ""),
    abstract: option(found[1]).t === "some",
    file,
    // A method at the class's own indent that is not private, protected or static.
    methods: [...text.slice(found.index).matchAll(/^ {2}(?:override )?(?:async )?([a-z]\w*)\(/gm)].map((method) => getOr(option(method[1]), "")).filter((method) => !NOT_RPC.includes(method)),
  })),
);
const lineage = (cls: Class): readonly Class[] => [cls, ...classes.filter((other) => other.name === cls.parent).flatMap(lineage)];

type Declared = Readonly<{ object: string; constant: string; kinds: Readonly<Record<string, readonly string[]>> }>;
const shapeOf = object({ object: str, fields: record(record(anything)) });
const protocols: readonly Declared[] = (
  await Promise.all(
    sourcesIn("src/core").map(async ({ file, text }) => {
      const constants = [...text.matchAll(/^export const (\w+): Protocol</gm)].map((found) => getOr(option(found[1]), ""));
      const module: Readonly<Record<string, unknown>> = constants.length > 0 ? ((await import(pathToFileURL(join(root, file)).href)) as Readonly<Record<string, unknown>>) : {};
      return constants.flatMap((constant) => {
        const shape = andThen(lookup(module, constant), shapeOf);
        return shape.t === "some" ? [{ object: shape.value.object, constant, kinds: Object.fromEntries(Object.entries(shape.value.fields).map(([kind, fields]) => [kind, Object.keys(fields).toSorted()])) }] : [];
      });
    }),
  )
).flat();

// `uses`: whether a caller uses the item. `kind`: for a field, the kind it belongs to.
type Item = Readonly<{ id: string; used: () => readonly string[]; kind: string }>;
const callers = [...sourcesIn("src/entry"), ...sourcesIn("src/do"), ...readdirSync(join(root, "src")).filter((name) => name.endsWith(".ts")).map((name) => ({ file: join("src", name), text: readFileSync(join(root, "src", name), "utf8") }))];
const using = (own: readonly string[], test: (text: string) => boolean): (() => readonly string[]) => () => callers.filter((caller) => !own.includes(caller.file) && test(caller.text)).map((caller) => caller.file);
const items: readonly Item[] = classes
  .filter((cls) => !cls.abstract)
  .flatMap((cls) => {
    const own = lineage(cls).map((c) => c.file);
    const spoken = protocols.filter((p) => p.object === cls.name);
    const names = (text: string): boolean => spoken.some((p) => new RegExp(`\\b${p.constant}\\b`).test(text));
    const methods = [...new Set(lineage(cls).flatMap((c) => c.methods))].map((method): Item => ({ id: `${cls.name}.${method}`, used: using(own, (text) => (method === WIRE_METHOD && spoken.length > 0 ? names(text) : new RegExp(`\\.${method}\\(`).test(text))), kind: "" }));
    const kinds = spoken.flatMap((p) =>
      Object.entries(p.kinds).flatMap(([kind, fields]): readonly Item[] => [
        { id: `${cls.name}#${kind}`, used: using(own, (text) => names(text) && new RegExp(`\\bt: "${kind}"`).test(text)), kind: "" },
        ...fields.map((field): Item => ({ id: `${cls.name}#${kind}.${field}`, used: () => [], kind: `${cls.name}#${kind}` })),
      ]),
    );
    return [...methods, ...kinds];
  })
  .toSorted((a, b) => (a.id < b.id ? -1 : 1));

// ---- the lock ----------------------------------------------------------------------------------------------
// item -> when it was first deployed (ms since the epoch; 0: before this file existed).
const locked: Readonly<Record<string, number>> = existsSync(lockFile) ? getOr(andThen(json(readFileSync(lockFile, "utf8")), record(int)), {}) : {};
const now = Date.now();
const since = (id: string): number => getOr(lookup(locked, id), Number.POSITIVE_INFINITY);
const out = (id: string): boolean => since(id) + SKEW_MS <= now;

if (argv.includes("--write")) {
  const stamp = argv.includes("--baseline") ? 0 : now;
  const next = Object.fromEntries(items.map((item) => [item.id, getOr(lookup(locked, item.id), stamp)]));
  writeFileSync(lockFile, `${JSON.stringify(next, Object.keys(next), 1)}\n`);
  const added = items.filter((item) => lookup(locked, item.id).t === "none").map((item) => item.id);
  const dropped = Object.keys(locked).filter((id) => !items.some((item) => item.id === id));
  console.log(`rpc.lock: ${items.length} items${added.length > 0 ? `\n  new, usable by callers from ${new Date(stamp + SKEW_MS).toISOString()}: ${added.join(", ")}` : ""}${dropped.length > 0 ? `\n  gone: ${dropped.join(", ")}` : ""}`);
} else {
  const waiting = (id: string): string => (lookup(locked, id).t === "none" ? "is not on the objects that are deployed" : `was first deployed ${Math.round((now - since(id)) / 1000)} s ago, and objects may run the code before it for ${SKEW_MS / 1000} s`);
  const early = items.filter((item) => item.kind === "" && !out(item.id)).flatMap((item) => {
    const by = item.used();
    return by.length > 0 ? [`${item.id} ${waiting(item.id)}, and is called from ${by.join(", ")}`] : [];
  });
  // A kind that is out there keeps its fields: an object from the last deploy decodes with the fields it knows.
  const reshaped = [
    ...items.filter((item) => item.kind !== "" && out(item.kind) && lookup(locked, item.id).t === "none").map((item) => `${item.id} is a new field of a kind that is already deployed`),
    ...Object.keys(locked)
      .filter((id) => id.includes("#") && id.includes(".") && !items.some((item) => item.id === id) && items.some((item) => item.id === id.slice(0, id.lastIndexOf("."))))
      .map((id) => `${id} is gone from a kind that is still there`),
  ];
  const fresh = items.filter((item) => item.kind === "" && !out(item.id)).map((item) => item.id);
  if (early.length + reshaped.length > 0) {
    console.error(
      [
        "rpc.lock: this deploy's callers would reach objects that do not understand them.",
        ...early.map((problem) => `  ${problem}`),
        ...(early.length > 0 ? ["  Expand in one deploy, use in the next: ship the object's side alone (bin/ship.sh records it), wait out the skew, then ship the callers."] : []),
        ...reshaped.map((problem) => `  ${problem}`),
        ...(reshaped.length > 0 ? ["  A deployed kind's fields never change. Add a new kind, ship it, then use it."] : []),
      ].join("\n"),
    );
    process.exit(1);
  } else {
    console.log(`rpc lock ok: ${items.length} items${fresh.length > 0 ? `; not yet usable by callers (and not used): ${fresh.join(", ")}` : ""}`);
  }
}
