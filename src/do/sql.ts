// SQLite through decoders: a row that does not decode is dropped, never half-read.
import type { Decoder } from "../core/decode.ts";
import { object, str } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { head, somes } from "../core/option.ts";
import { annotate } from "../telemetry.ts";

export const all = <T>(sql: SqlStorage, d: Decoder<T>, query: string, ...bindings: readonly SqlStorageValue[]): readonly T[] => {
  const raw = sql.exec(query, ...bindings).toArray();
  const rows = somes(raw.map((row) => d(row)));
  // Stored data this code cannot read is a bug (a schema and its decoder disagree). It must never pass quietly.
  (rows.length < raw.length ? [raw.length - rows.length] : []).forEach((dropped) =>
    annotate("storage.undecodable", { outcome: "undecodable", dropped, table: query.replace(/^.*?\bFROM\s+(\w+).*$/s, "$1") }),
  );
  return rows;
};

export const one = <T>(sql: SqlStorage, d: Decoder<T>, query: string, ...bindings: readonly SqlStorageValue[]): Option<T> =>
  head(all(sql, d, query, ...bindings));

// Asking whether a table exists writes nothing: a probe of a missing name leaves storage empty.
export const hasTable = (sql: SqlStorage, name: string): boolean =>
  all(sql, object({ name: str }), "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", name).length > 0;
