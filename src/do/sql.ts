// SQLite through decoders: a row that does not decode is dropped, never half-read.
import type { Decoder } from "../core/decode.ts";
import { object, str } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { head, somes } from "../core/option.ts";
import type { Counted, Sql } from "../rpc/sqlite.ts";
import { counted } from "../rpc/sqlite.ts";
import { NOTHING_SPENT, annotate, spend } from "../telemetry.ts";

// THE way an object reaches its SQLite: every Durable Object class makes one of these from `ctx.storage.sql`
// and runs every statement through it. Each statement is run to its end and its rows read and written are
// charged to the invocation that ran it (telemetry.ts `spend`; docs/internals.md "Cost").
export const metered = (sql: SqlStorage): Counted => counted({ sql, tell: (statement) => spend({ ...NOTHING_SPENT, ...statement }) });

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
