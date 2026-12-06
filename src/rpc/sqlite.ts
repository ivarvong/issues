// The server's ports on a Durable Object's SQLite: statements and their rows counted, and the reply memory as a table.
// `Sql` is the one method of SqlStorage this needs, so node's own SQLite can stand in for it in a test.
import { int, num, object, str } from "../core/decode.ts";
import { andThen, getOr, head, option, somes } from "../core/option.ts";
import type { Replies } from "./server.ts";

export type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };

// What statements cost in storage: how many ran, and the rows they read and wrote as their cursors counted them.
export type Spent = Readonly<{ statements: number; rows_read: number; rows_written: number }>;
export const NOTHING_SPENT: Spent = { statements: 0, rows_read: 0, rows_written: 0 };
// A cursor's own count (SqlStorageCursor: `rowsRead`, `rowsWritten`). A database that does not count (node's
// own SQLite, in a test) reads as 0.
const countOf = ({ cursor, name }: Readonly<{ cursor: object; name: string }>): number => getOr(andThen(option(Reflect.get(cursor, name) as unknown), num), 0);

// The same database, counting every statement run through it and the rows each read and wrote.
// Cloudflare: a cursor's counts "may increase as you iterate the cursor", and "the final value is used for SQL
// billing". So every statement is run to its end HERE (`toArray`) before its counts are read, whatever the
// caller does with the result: no cursor is ever left part-read, and what is counted is what is billed.
// One statement per `exec`: for several in one string the cursor is the last one's, and the rest would go
// uncounted. `spent`: the totals since this port was made. `tell`: told of each statement as it ends, so that
// whoever wired the port can charge it to the invocation that ran it.
export type Counted = Readonly<{ sql: Sql; spent: () => Spent }>;
export const counted = ({ sql, tell }: Readonly<{ sql: Sql; tell: (statement: Spent) => void }>): Counted => {
  const run = { spent: NOTHING_SPENT };
  return {
    sql: {
      exec: (query, ...bindings) => {
        const cursor = sql.exec(query, ...bindings);
        const rows = cursor.toArray();
        const statement: Spent = { statements: 1, rows_read: countOf({ cursor, name: "rowsRead" }), rows_written: countOf({ cursor, name: "rowsWritten" }) };
        run.spent = { statements: run.spent.statements + 1, rows_read: run.spent.rows_read + statement.rows_read, rows_written: run.spent.rows_written + statement.rows_written };
        tell(statement);
        return { toArray: () => rows };
      },
    },
    spent: () => run.spent,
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
