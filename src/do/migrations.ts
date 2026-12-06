// The migration steps, in order, as data. docs/migrations.md is the manual; read it before adding one.
//
// Stored data survives every deploy, so a stored shape is never changed by starting again somewhere else (the
// naming epoch is frozen: src/core/names.ts). It is changed in place: every object applies the steps it still
// lacks to its own SQLite when it wakes, before its first statement, in one transaction (do/sql.ts `stored`).
//
// A step adds ONE column to ONE table that objects already hold, and says so:
//   name        its name for good: in telemetry (`storage.migrated`) and in schema.lock
//   table       the table it changes. An object that does not hold the table has nothing to do: every table
//               is made by the first write that needs it, from the CREATE statement as it is now
//   column      the column it adds. An object whose table has the column has applied the step: that is the
//               whole record of what an object has applied, and it costs no row
//   statements  one `ALTER TABLE <table> ADD COLUMN <column> <type> NOT NULL DEFAULT <constant>`, then at most
//               `UPDATE <table> SET ...` statements that fill it, and only for a table of one row
//
// The list only grows. A step that has shipped is never edited, moved or removed, and the CREATE statement of
// its table gains the same column in the same commit, so that an object made tomorrow and an object migrated
// tomorrow hold the same shape. bin/schema.ts (run by bin/ship.sh) checks all of it against schema.lock.
//
// This file imports nothing: bin/schema.ts reads it under node.
export type Step = Readonly<{ name: string; table: string; column: string; statements: readonly string[] }>;

export const MIGRATIONS: readonly Step[] = [];
