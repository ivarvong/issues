// The server's ports on a Durable Object's SQLite: statements counted, and the reply memory as a table.
// `Sql` is the one method of SqlStorage this needs, so node's own SQLite can stand in for it in a test.
import { int, object, str } from "../core/decode.ts";
import { head, somes } from "../core/option.ts";
import type { Replies } from "./server.ts";

export type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };

// The same database, counting every statement run through it.
export const counted = (sql: Sql): Readonly<{ sql: Sql; statements: () => number }> => {
  const run = { statements: 0 };
  return {
    sql: {
      exec: (query, ...bindings) => {
        run.statements += 1;
        return sql.exec(query, ...bindings);
      },
    },
    statements: () => run.statements,
  };
};

const TABLE = "CREATE TABLE IF NOT EXISTS rpc_reply (operation_id TEXT PRIMARY KEY, at INTEGER NOT NULL, reply TEXT NOT NULL)";
const rememberedOf = object({ operation_id: str, at: int, reply: str });
// Call these inside the step's transaction (server.ts does). The table is made by the first reply remembered:
// recalling from an object that never remembered one writes nothing.
export const sqlReplies = ({ sql, max_count, max_age_ms }: Readonly<{ sql: Sql; max_count: number; max_age_ms: number }>): Replies => {
  const exists = (): boolean => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rpc_reply'").toArray().length > 0;
  return {
    max_count,
    max_age_ms,
    recall: (operation_id) => head(somes((exists() ? sql.exec("SELECT operation_id, at, reply FROM rpc_reply WHERE operation_id = ?", operation_id).toArray() : []).map(rememberedOf))),
    remember: (entry) => {
      sql.exec(TABLE);
      sql.exec("INSERT OR REPLACE INTO rpc_reply (operation_id, at, reply) VALUES (?, ?, ?)", entry.operation_id, entry.at, entry.reply);
    },
    prune: (keep) => {
      sql.exec("DELETE FROM rpc_reply WHERE at < ? OR operation_id NOT IN (SELECT operation_id FROM rpc_reply ORDER BY at DESC, rowid DESC LIMIT ?)", keep.since, keep.max_count);
    },
  };
};
