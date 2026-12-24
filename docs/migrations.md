# Migrations: changing a stored shape without losing what is stored

Real projects keep their issues here. Until 2026-12-06 a change to a stored shape gave every object a new name instead, which started an empty world and left what was written before out of reach. Object names now hold no version at all, so there is nothing to change to do that.

## The rule

**Stored data survives every deploy.** Three things hold it, and [`bin/schema.ts`](../bin/schema.ts), the first gate of [`bin/ship.sh`](../bin/ship.sh), fails the deploy when any of them is broken:

1. **An object's name never changes.** [`schema.lock`](../schema.lock) records what every kind of object is called, by example (`EXAMPLES` in [`src/core/names.ts`](../src/core/names.ts)). A name that comes out differently fails, and `--write` does not record it.
2. **A table keeps the shape it first shipped with, unless a migration step changes it.** [`schema.lock`](../schema.lock) holds every `CREATE` statement as it first shipped. The statement in the code may differ from that only by what the steps on its table add. The gate builds both in SQLite (the first statement plus the steps, and the statement as it is now) and compares the columns: name, type, `NOT NULL`, default and order.
3. **The list of steps only grows.** `schema.lock` holds each step's name and hash, in order. A recorded step that was edited, moved or removed fails.

## The mechanism

A step is data, in [`src/do/migrations.ts`](../src/do/migrations.ts):

```ts
{ name: "issue-priority", table: "issue", column: "priority",
  statements: ["ALTER TABLE issue ADD COLUMN priority INTEGER NOT NULL DEFAULT 3"] }
```

- **A step adds one column to one table.** New tables need no step: every table is made by the first write that needs it, from the `CREATE` statement as it is now ([sql.md](sql.md)).
- **The column is the record.** An object has applied a step when its table has the step's column. So there is no version row: an object that needs no step writes nothing, and an object made after the step (from the current `CREATE` statement) has nothing to apply. This is the per-object schema version, derived from the schema instead of stored beside it.
- **Every object applies what it lacks when it wakes, before its first statement.** Every class reaches SQLite through one port (`stored` in [`src/do/sql.ts`](../src/do/sql.ts)). The first statement after a wake waits for `migrated`: it asks `PRAGMA table_info` once for each table the steps name, and runs the statements of every pending step, in list order, in **one transaction**.
- **Idempotent.** A step that was applied is not pending, so a second run finds nothing. A step whose table the object does not hold is not pending either.
- **A step that fails undoes all of them and throws.** The object serves nothing on storage it could not bring up to date: the call that woke it fails, the gateway answers `503` with `Retry-After: 1`, and the next call tries again. A `storage.migrated` line with `outcome: "failed"` names the steps. A failing step is a bug to fix forward at once: every object of that kind answers `503` until it is.

Telemetry: one `storage.migrated` line per wake that applied anything: `outcome` (`applied`, `failed`), `steps` (the names), `count`. It is written inside the invocation that woke the object, so the rows it wrote are on that invocation's `object` event.

## Cost

Measured in the local runtime (2026-12-06); production is assumed to count the same way and this is not verified there.

| | Statements | Rows read | Rows written |
|---|---|---|---|
| Today: no step exists | 0 more | 0 | 0 |
| A wake, once steps exist | 1 `PRAGMA table_info` per table the steps name | 0 | 0 |
| An object that applies one `ADD COLUMN` (a two-column table) | 1 more | 3 | 1, once per object |

The cost pins in [`test/ledger/cost.test.ts`](../test/ledger/cost.test.ts) did not move with this mechanism. The first real step adds statements (not rows) to every operation that wakes an object: the pins that count statements move then, and are updated in that commit.

## Adding a step

1. Append the step to `MIGRATIONS`. Never edit or reorder what is there.
2. Add the same column, with the same type and default, as the **last column** of the table's `CREATE` statement.
3. `node bin/schema.ts --write`, and commit `schema.lock` with the change. The gate runs the step on the table as it was and refuses one that does not add exactly its column.
4. Add the column to [sql.md](sql.md).
5. Ship it as the **expand** deploy of the three below.

## Version skew: expand, use, contract

An object's storage is read and written only by that object, and a deploy moves each object from the old code to the new once, when it next starts (up to about 300 s later for an object that stays busy). Old code meets new rows in two cases: a deploy that is rolled back, and a gradual rollout that moves an object back. Whether the platform can ever run the older build in an object after the newer one within a single full deploy is not documented either way, so the rule below assumes it can.

What old code does with a migrated table:

- **It reads it.** Every row is decoded by column name and a column the decoder does not name is ignored. An added column does not break a read.
- **It writes it.** The entity row is written with `INSERT OR REPLACE` naming the columns the code knows. A column it does not name takes its **default**. That is why a step's column must be `NOT NULL DEFAULT`: the write succeeds. It is also the hazard: old code that rewrites a row resets the new column to its default.

So a change that needs a new column is three deploys:

| Deploy | Ships | Safe because |
|---|---|---|
| **Expand** | The step, the `CREATE` statement, and code that reads the column and writes it back unchanged. Nothing depends on it yet | Older code ignores the column and leaves it at its default, which is all it holds |
| **Use**, at least 330 s later and once the expand deploy will not be rolled back | Code that sets the column and acts on it | Every build that can still run in an object carries the column through its writes |
| **Contract**, if ever | Code stops reading an old column | The old column stays in the table. Dropping a column is not a step |

`bin/schema.ts` checks the shapes and the list. It cannot see whether code depends on a column, so the expand-then-use order is held by review, not by a gate. (For RPC surfaces the same order is enforced: [rpc.md](rpc.md), `bin/rpc-lock.ts`.)

The same reasoning covers a rollback of the use deploy: the expand build carries the column through, so nothing is lost. A rollback past the expand deploy puts back code that resets the column on every write, which is why use waits until expand is settled.

## What is forbidden

- **Changing what an object is named.** Moving data between two ways of naming takes a new Worker and an import: [production.md](production.md).
- **Editing, reordering or removing a step** that is in `schema.lock`.
- **Changing a `CREATE` statement** in any way except adding the columns of new steps at its end. That includes constraints, column order, and removing the statement of a table that has shipped.
- **A step that is not an added column:** dropping or renaming a column, changing a type, a new index on a table that already holds rows. Measured locally, `RENAME COLUMN` wrote 10 rows and `DROP COLUMN` 7 on a two-column table, and neither is something older code survives.
- **A nullable column, or one with no default.** Older code could not write the row, and a row from before the step would decode as nothing.
- **A fill (`UPDATE`) on a table that can hold many rows** (`row`, `label`, `comment`, `op`, `gone`, `revoked`, `pool`). A step runs inside the call that woke the object, and every operation is bounded. A fill is allowed only on a table of one row (`one INTEGER PRIMARY KEY CHECK (one = 1)`). For the others the default has to be the right reading of an old row.
- **Two tables with one name** in different classes: a name is one shape.

When a change does not fit, the gate is what changes first, deliberately and with its own test ([`test/core/schema.test.ts`](../test/core/schema.test.ts)), not the rule.

## What proves it

- [`test/ledger/migration.test.ts`](../test/ledger/migration.test.ts): real objects written before two fixture steps apply them once in the read that wakes them, and their issue, comments and namespace read back unchanged; an object without a step's table applies nothing and writes no row; a step that fails leaves the table as it was, answers `503`, and is applied by the next call. No step has shipped yet, so the steps are a fixture put where the shipped list is read (`shipped` in `src/do/sql.ts`); the objects, tables and pass are the real ones.
- [`test/core/schema.test.ts`](../test/core/schema.test.ts): the gate refuses a changed object name, a changed `CREATE` with no step, a step with no matching `CREATE`, an edited or removed step, and a step that is not an added column.

Not verified: any of this in production (no step has shipped), and that production authorizes `PRAGMA table_info` as the local runtime does (same runtime code, different build).
