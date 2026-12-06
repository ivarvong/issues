// SQLite through decoders: a row that does not decode is dropped, never half-read.
import type { Decoder } from "../core/decode.ts";
import { object, str } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { getOr, head, option, somes } from "../core/option.ts";
import type { Counted, Sql } from "../rpc/sqlite.ts";
import { counted } from "../rpc/sqlite.ts";
import { NOTHING_SPENT, annotate, spend } from "../telemetry.ts";
import type { Step } from "./migrations.ts";
import { MIGRATIONS } from "./migrations.ts";

// Each statement is run to its end and its rows read and written are charged to the invocation that ran it
// (telemetry.ts `spend`; docs/internals.md "Cost").
const metered = (sql: SqlStorage): Counted => counted({ sql, tell: (statement) => spend({ ...NOTHING_SPENT, ...statement }) });

type Asked<T> = Readonly<{ sql: Sql; decoder: Decoder<T>; query: string; bindings: readonly SqlStorageValue[] }>;

export const all = <T>({ sql, decoder, query, bindings }: Asked<T>): readonly T[] => {
  const raw = sql.exec(query, ...bindings).toArray();
  const rows = somes(raw.map((row) => decoder(row)));
  // Stored data this code cannot read is a bug (a schema and its decoder disagree). It must never pass quietly.
  (rows.length < raw.length ? [raw.length - rows.length] : []).forEach((dropped) =>
    annotate("storage.undecodable", { outcome: "undecodable", dropped, table: query.replace(/^.*?\bFROM\s+(\w+).*$/s, "$1") }),
  );
  return rows;
};

export const one = <T>(asked: Asked<T>): Option<T> => head(all(asked));

// Asking whether a table exists writes nothing: a probe of a missing name leaves storage empty.
export const hasTable = (sql: Sql, name: string): boolean =>
  all({ sql, decoder: object({ name: str }), query: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", bindings: [name] }).length > 0;

// Which of its tables an object has. A table is made by the first write that needs it, so an object that never
// took a comment has no comment table, and a statement on a table that may not be there asks first.
//   has      asks SQLite once for each table, and remembers the answer for as long as the object is in memory:
//            only the object itself makes its tables, and it says so (`made`)
//   unknown  not known to be there, without asking: the writer then runs its CREATE ... IF NOT EXISTS
//   made     told once the transaction that made them has committed (a rolled back CREATE is not remembered)
export type Tables = Readonly<{ has: (name: string) => boolean; unknown: (name: string) => boolean; made: (names: readonly string[]) => void }>;
export const tablesOf = (sql: Sql): Tables => {
  const known = new Map<string, boolean>();
  const held = (name: string): boolean => known.get(name) === true;
  return {
    has: (name) => {
      const found = known.has(name) ? held(name) : hasTable(sql, name);
      known.set(name, found);
      return found;
    },
    unknown: (name) => !held(name),
    made: (names) => names.forEach((name) => void known.set(name, true)),
  };
};

// ---- migrations (docs/migrations.md) -------------------------------------------------------------------------
// The steps every object holds itself to. A test puts its own list here; nothing else does.
export const shipped = { steps: (): readonly Step[] => MIGRATIONS };

// The steps this object has not applied: those whose table it holds without their column. Asked of SQLite
// once for each table the steps name (`PRAGMA table_info` reads no rows, and answers nothing for a table that
// is not there). An object that does not hold a table has nothing to do for it: the write that makes the
// table makes it from the CREATE statement as it is now.
const columnOf = object({ name: str });
export const pendingIn = ({ sql, steps }: Readonly<{ sql: Sql; steps: readonly Step[] }>): readonly Step[] => {
  const held = new Map([...new Set(steps.map((step) => step.table))].map((table) => [table, all({ sql, decoder: columnOf, query: `PRAGMA table_info(${table})`, bindings: [] }).map((column) => column.name)] as const));
  return steps.filter((step) => {
    const columns = getOr(option(held.get(step.table)), []);
    return columns.length > 0 && !columns.includes(step.column);
  });
};

// Bring this object's storage up to date: every step it lacks, in order, in ONE transaction, so it holds the
// shape from before or the shape of now and never one in between. Applying is idempotent: a step that was
// applied is no longer pending, so a second run finds nothing and writes nothing. A step that fails undoes
// them all and throws: the object serves nothing on storage it could not bring up to date, the call that woke
// it fails (a 503 at the gateway), and the next call tries again. Either way one `storage.migrated` line says
// which steps, and what became of them. What it returns: the names of the steps it applied.
export const migrated = ({ storage, sql, steps }: Readonly<{ storage: DurableObjectStorage; sql: Sql; steps: readonly Step[] }>): readonly string[] => {
  const pending = steps.length === 0 ? [] : pendingIn({ sql, steps });
  (pending.length === 0 ? [] : [pending]).forEach((applying) => {
    const done = { applied: false };
    try {
      storage.transactionSync(() => applying.forEach((step) => step.statements.forEach((statement) => sql.exec(statement))));
      done.applied = true;
    } finally {
      annotate("storage.migrated", { outcome: done.applied ? "applied" : "failed", steps: applying.map((step) => step.name).join(","), count: applying.length });
    }
  });
  return pending.map((step) => step.name);
};

// THE way an object reaches its SQLite: every Durable Object class makes one of these from `ctx.storage` and
// runs every statement through it. The first statement after a wake is held until the object's storage is up
// to date (`migrated`), so no statement of any class ever meets a table in an old shape; every statement is
// counted (`metered`). With no steps to hold to, it is the counted port and nothing more: no statement is
// added and no row is read or written.
export const stored = (storage: DurableObjectStorage): Counted => {
  const port = metered(storage.sql);
  const woke = { current: false };
  return {
    sql: {
      exec: (query, ...bindings) => {
        (woke.current ? [] : [shipped.steps()]).forEach((steps) => {
          migrated({ storage, sql: port.sql, steps });
          woke.current = true;
        });
        return port.sql.exec(query, ...bindings);
      },
    },
    spent: port.spent,
  };
};
