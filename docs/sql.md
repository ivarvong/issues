# Storage: every table and every query

Every Durable Object uses its own SQLite database. This file lists every `CREATE` statement and every query, with how each query is answered.

Stored data survives every deploy. The naming epoch (`src/core/names.ts`) is frozen at 9, a table keeps the shape it first shipped with unless a migration step adds a column to it, and every object applies the steps it lacks when it wakes, before its first statement: see [migrations.md](migrations.md). `bin/schema.ts` refuses a deploy that breaks any of this, against `schema.lock`. No step has shipped: every table below is as it was first shipped.

Query plans were checked with `EXPLAIN QUERY PLAN` on SQLite 3.51 against 200,000 rows.

## Schema

### Issue object (`src/do/issue.ts`)

The whole issue is one row of one table: its identity (the first line of columns, written at create and never changed) and its state. An issue that is created and never patched or commented on has this table and no other.

```sql
CREATE TABLE IF NOT EXISTS issue (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  account TEXT NOT NULL, namespace TEXT NOT NULL, key TEXT NOT NULL, display_key TEXT NOT NULL,
  create_token TEXT NOT NULL, create_hash TEXT NOT NULL, creator TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, title TEXT NOT NULL, body TEXT, state TEXT NOT NULL,
  labels TEXT NOT NULL, assignee TEXT,
  comment_count INTEGER NOT NULL, next_comment_seq INTEGER NOT NULL,
  revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL,
  last_op TEXT NOT NULL);
-- Made by the first write of a body longer than 4,096 characters (LIMITS.inline_body_characters):
CREATE TABLE IF NOT EXISTS body (one INTEGER PRIMARY KEY CHECK (one = 1), body TEXT NOT NULL);
```

`issue.body` is the body itself while it is at most 4,096 characters, and `NULL` once it is longer: then it is the one row of `body`. The issue row is rewritten on every write and again when the index confirms, so a long body is kept out of it; a short one rides in it and costs no table and no row.

### Namespace object (`src/do/namespace.ts`)

```sql
CREATE TABLE IF NOT EXISTS namespace (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  account TEXT NOT NULL, namespace TEXT NOT NULL, display_key TEXT NOT NULL,
  create_token TEXT NOT NULL, create_hash TEXT NOT NULL, creator TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, archived INTEGER NOT NULL,
  jurisdiction TEXT NOT NULL, location_hint TEXT NOT NULL,
  revision INTEGER NOT NULL, shard TEXT, indexed_revision INTEGER NOT NULL,
  last_op TEXT NOT NULL);
```

### Tables an issue or namespace object may never need (`src/do/entity.ts`)

Each is made by the first write that needs it, in that write's transaction: `op` by the first patch, `comment` and its index by the first comment, `gone` by the first comment removed. A statement on a table that may not exist asks `sqlite_master` first, once per table for as long as the object is in memory (`Tables` in `src/do/sql.ts`).

```sql
CREATE TABLE IF NOT EXISTS op (seq INTEGER PRIMARY KEY, key TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS comment (
  seq INTEGER PRIMARY KEY, op TEXT NOT NULL, hash TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS comment_op ON comment (op);
CREATE TABLE IF NOT EXISTS gone (op TEXT PRIMARY KEY) WITHOUT ROWID;
```

Why this shape (rows written, as the counted port reports them in the local runtime; `test/ledger/cost.test.ts`): making a table is 2 rows written, 3 when it has a text primary key and a rowid (the key is then an index of its own), and an index is 1. Every issue is its own object, so every create paid for every table: 15 rows of schema before this (epoch 8: `identity`, `issue`, `body`, `comment`, `comment_op`, `op`, `gone`), 2 now. `gone` holds nothing but its key, so `WITHOUT ROWID` makes the table its own index: 2 rows to make and 1 per removed comment, not 3 and 2. `op` has no index on its key: an index entry is a row written on every patch ($1.00 per million), and reading the log through instead is rows read ($0.001 per million each) of a log that holds one day's patches of one issue, 1,024 at the very most, which is where the two prices meet.

### Index shard (`src/do/shard.ts`)

```sql
CREATE TABLE IF NOT EXISTS row (
  seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, display_id TEXT NOT NULL, revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  state TEXT NOT NULL, title TEXT NOT NULL, creator TEXT NOT NULL,
  assignee TEXT, comment_count INTEGER NOT NULL, labels TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS by_created ON row (created_at DESC, id);
CREATE INDEX IF NOT EXISTS by_updated ON row (updated_at DESC, id);
CREATE TABLE IF NOT EXISTS label (
  label TEXT NOT NULL, created_at INTEGER NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (label, created_at, id)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  version INTEGER NOT NULL, pool_version INTEGER NOT NULL, writable INTEGER NOT NULL);
```

### Account config object (`src/do/account-config.ts`)

```sql
CREATE TABLE IF NOT EXISTS pool (name TEXT PRIMARY KEY, record TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS revoked (token_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS revocation (one INTEGER PRIMARY KEY CHECK (one = 1), revoked_before INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS revocation_version (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS flag_overrides (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, flags TEXT NOT NULL);
```

All five are made together by the object's first write of any kind, so an object has all of them or none, and it asks `sqlite_master` once per wake whether it has them (until 2026-12-06 every read asked, once per table: 10 of the 13 rows a revocations read counted). `flag_overrides` and `revocation_version` were added inside epoch 8 without a new epoch; since epoch 9 no object lacks them.

The record of mints (README "Listing tokens") is three more, made together by the first mint the object records, whether or not it holds the five above. They are new tables, not a change to a shipped one: no migration step ([migrations.md](migrations.md)).

```sql
CREATE TABLE IF NOT EXISTS minted (issued_at INTEGER NOT NULL, token_id TEXT NOT NULL, ancestors TEXT NOT NULL, root_issued_at INTEGER NOT NULL,
  scope TEXT NOT NULL, actions TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (issued_at, token_id)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS minted_expiry ON minted (expires_at);
CREATE TABLE IF NOT EXISTS minted_since (one INTEGER PRIMARY KEY CHECK (one = 1), since INTEGER NOT NULL);
```

`ancestors` and `actions` are JSON lists. No column holds the token or a hash of it. `minted_since` is when the object began recording, as the issue time of the first token it recorded: every token issued since is in `minted`.

### Flag replica (`src/do/flag-replica.ts`)

```sql
CREATE TABLE IF NOT EXISTS ruleset (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, change_id TEXT NOT NULL, flags TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proposal (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, promised TEXT NOT NULL, accepted TEXT NOT NULL);
```

`proposal` was added inside epoch 8 in the same way as `flag_overrides` (2026-12-06): a replica written before it has promised and accepted nothing. `promised` is a ballot as JSON; `accepted` is a JSON list holding no ruleset or one, with the ballot it was accepted under ([flags.md](flags.md)).

Three objects (`flags-0`, `flags-1`, `flags-2`) each hold this one row: see [flags.md](flags.md). Their names carry no epoch.

An issue or namespace object creates its one table in the transaction that creates the entity, and each further table in the first write that needs it. A shard creates its schema on its first write. A read of a name that was never written creates nothing.

## Queries

### Issue and namespace objects

| When | Query | How it is answered |
|---|---|---|
| Cold start, every class, once steps exist | `PRAGMA table_info(<table>)`, once per table the migration steps name; then the statements of each pending step, in one transaction | reads no rows; today there are no steps and nothing runs ([migrations.md](migrations.md)) |
| Cold start | `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?` | is there an entity at all (and later, once per table: is there a patch log, are there comments) |
| Cold start (issue) | `SELECT * FROM issue`, and `SELECT body FROM body` when the row holds no body | one row each |
| Cold start (namespace) | `SELECT * FROM namespace` | one row |
| Every write (the create too), and again when the index confirms | `INSERT OR REPLACE INTO issue ...` (or `namespace`) | 1 row: identity, state, and a body of at most 4,096 characters |
| A write that changes a long body | `INSERT OR REPLACE INTO body (one, body) VALUES (1, ?)` | 1 row, up to 65,536 characters |
| A write that makes a long body short | `DELETE FROM body` | 1 row |
| Patch with a key: seen before? | `SELECT hash FROM op WHERE key = ? AND at >= ?` | reads the log through: the patches of the last 24 hours, at most 1,032 rows |
| Patch with a key: remember it | `INSERT INTO op (key, hash, at) VALUES (?, ?, ?) RETURNING seq` | 1 row, no index entry |
| ... every 8th patch: bound by age and by count | `DELETE FROM op WHERE seq IN (SELECT seq FROM op ORDER BY seq LIMIT 16) AND (at < ? OR seq <= ?)` | reads 16 rows from the old end |
| Comment add: replay? | `SELECT * FROM comment WHERE op = ?` | index `comment_op` |
| Comment add: was it removed? | `SELECT 1 FROM gone WHERE op = ?` | primary key seek |
| Comment add, edit | `INSERT OR REPLACE INTO comment ...` | 1 row |
| Comment remove | `INSERT OR IGNORE INTO gone (op) SELECT op FROM comment WHERE seq = ?`, `DELETE FROM comment WHERE seq = ?` | rowid seeks |
| Comment read | `SELECT * FROM comment WHERE seq = ?` | rowid seek |
| Comment list | `SELECT *, length(CAST(body AS BLOB)) AS bytes FROM comment WHERE seq > ? ORDER BY seq LIMIT ?` | rowid range, no sort: one comment more than the page can hold, so the page knows whether more follow; `commentPage` (`src/core/entity.ts`) cuts it by count and by bytes |

### Index shard

| When | Query | How it is answered |
|---|---|---|
| Cold start | `SELECT * FROM meta` | one row |
| Put: what is held for this entity? | `SELECT * FROM row WHERE id = ?` | unique index seek |
| Put | `INSERT INTO row (...) VALUES (...) ON CONFLICT (id) DO UPDATE SET ...` | a new row: 1 row and its 3 index entries. A held row: the row and its `by_updated` entry (`created_at` is not in the `SET`, so `by_created` is not rewritten) |
| Put: labels | `INSERT OR REPLACE INTO label ...`, `DELETE FROM label WHERE label = ? AND created_at = ? AND id = ?` | 1 row per label the row gained or lost; a label it keeps is not touched |
| First put after a wake, then every 1,024th put; a put that seals; `setPool` | `INSERT OR REPLACE INTO meta ...` | 1 row. `version` is stored as a lease the version has not reached, not on every put (`src/core/shard.ts`) |
| Estimated rows | `SELECT max(seq) AS n FROM row` | rowid seek, once per wake: after that the shard counts its own inserts |
| List | `SELECT row.* FROM row [WHERE ...] ORDER BY <created_at or updated_at> <dir>, row.id ASC LIMIT ?` | walks `by_created` or `by_updated` in order and stops at the limit; the cursor is an index range bound |
| List by label, in creation order | `SELECT row.* FROM label CROSS JOIN row ON row.id = label.id WHERE label.label = ? ... ORDER BY label.created_at <dir>, label.id ASC LIMIT ?` | walks the label's own rows only |
| List by label, in update order | the list query with `EXISTS (SELECT 1 FROM label WHERE ...)` | walks `by_updated`, one label seek per row |

`state`, `assignee`, `creator` and `since` are filters applied while walking the order index. A filter that matches few rows reads many: see Known costs.

### Account config object

| When | Query | How it is answered |
|---|---|---|
| Pool read | `SELECT record FROM pool WHERE name = ?` | primary key seek |
| Pool change | `INSERT OR REPLACE INTO pool (name, record) VALUES (?, ?)` | 1 row |
| Revocations read | `SELECT version FROM revocation_version`, `SELECT revoked_before FROM revocation`, `SELECT token_id FROM revoked WHERE expires_at > ?` | at most 1,000 rows |
| Revoke | `DELETE FROM revoked WHERE expires_at <= ?`, the `revocation_version` upsert (version + 1), `SELECT count(*) AS n FROM revoked WHERE token_id != ?`, then `INSERT OR REPLACE INTO revoked ...` or the `revocation` upsert | at most 1,000 rows read |
| Record a mint | `DELETE FROM minted WHERE (issued_at, token_id) IN (SELECT ... WHERE expires_at <= ? ORDER BY expires_at LIMIT 100) RETURNING token_id`, then `INSERT OR IGNORE INTO minted ...` | the expired rows through `minted_expiry`, at most 100 dropped; 1 row and its index entry written |
| List tokens | `SELECT ... FROM minted WHERE (issued_at, token_id) > (?, ?) AND expires_at > ? ORDER BY issued_at, token_id LIMIT ?`, `SELECT since FROM minted_since`, `SELECT revoked_before FROM revocation`, `SELECT token_id, expires_at FROM revoked WHERE token_id IN (SELECT value FROM json_each(?)) AND expires_at > ?` | a primary key range, plus the expired rows not yet tidied inside it; the revocations by key, for the page's tokens and their ancestors only |

| Flag overrides read | `SELECT version, flags FROM flag_overrides` | 1 row, at most 16 KiB |
| Flag overrides replace | the read above, then `INSERT OR REPLACE INTO flag_overrides (one, version, flags) VALUES (1, ?, ?)` | 1 row, in one transaction |

### Flag replica

| When | Query | How it is answered |
|---|---|---|
| Read | `SELECT version, change_id, flags FROM ruleset`, `SELECT version, promised, accepted FROM proposal` | 1 row each, at most 256 KiB each |
| Store | the read above, then `INSERT OR REPLACE INTO ruleset (one, version, change_id, flags) VALUES (1, ?, ?, ?)` when the offer is greater | 1 row, in one transaction |
| Prepare, accept | the read above, then `INSERT OR REPLACE INTO proposal (one, version, promised, accepted) VALUES (1, ?, ?, ?)` when granted | 1 row, in one transaction |

## Audit of 2026-12-05

Found and fixed:

| # | Kind | Finding | Fix | Evidence |
|---|---|---|---|---|
| 1 | Correctness | **Lost update on the pool record.** A growth step read the record, waited on its shards, then folded their acks onto the copy it read before waiting. A seal landing in between was overwritten: the sealed shard became writable again and two different records carried the same version. | Acks are folded onto the record as stored after the wait. | Test in `test/faults`; it fails with the fix reverted. |
| 2 | Correctness | **A patch could be applied twice.** A key whose earlier row had expired but was not yet pruned was inserted with `OR IGNORE` and then deleted by the prune in the same statement group, so the new write was not remembered. | `INSERT OR REPLACE`. | Reproduced in SQLite: old statements leave 0 rows for the key, new leave 1. |
| 3 | Correctness | **Revocations could be silently dropped.** The record returned the 10,000 revocations expiring last; one more and the earliest-expiring revoked token was valid again. | The table is bounded at 1,000; past it a single-token revocation is `409 revocation_limit`. | Test in `test/api`. |
| 4 | Observability | A stored row that failed to decode was dropped without a trace: an issue would read as missing. | `storage.undecodable` with the table and count. | |
| 5 | Efficiency | The issue row, body included (up to 1 MiB), was rewritten twice per write: at commit and when the index confirmed. A comment rewrote 2 MiB. | The body has its own table, written only when it changes. | Test: body survives unrelated writes and an eviction. |
| 6 | Efficiency | Every patch scanned and sorted the whole replay log (up to 1,024 rows) twice to prune it. | Two rowid seeks. | Query plans above. |
| 7 | Efficiency | A label filter walked every row of the shard: 39 ms at 200,000 rows for a rare label, growing with the shard. | In creation order the list walks the label's rows: under 1 ms. | Timed in SQLite. |
| 8 | Efficiency | `CREATE TABLE IF NOT EXISTS` ran on every write: 5 statements per shard put, 1 per patch, 1 per comment add. | Schema is created once. | |
| 9 | Efficiency | The revocation read sorted the whole table with no index. | No sort; the table is bounded. | |

Known costs, not changed:

- **Selective filters read many rows.** A list with `assignee=`, `creator=`, `state=` or `since=` (in creation order), or a label in update order, walks the order index until it has a page. If matches are rare it reads the whole shard. It is bounded by the shard read timeout (2 s, `LIMITS.rpc_shard_read_ms`), after which the list is `503`. Indexes on these would add one index write per put each.
- **The row id is the entity's object name**, stored four times per row (the table and three indexes) and once per label. It repeats the account and namespace in every row. A shard seals on bytes, so this lowers the rows per shard.
- **`gone` grows by one row per removed comment** and is never pruned.
- **The retry timer is armed in the same write batch as the commit** by relying on the runtime's write coalescing (no `await` between them).
