// SQLite through decoders: a row that does not decode is dropped, never half-read.
import type { Decoder } from "../core/decode.ts";
import { object, str } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { head, somes } from "../core/option.ts";
import type { Sql } from "../rpc/sqlite.ts";
import { annotate } from "../telemetry.ts";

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
