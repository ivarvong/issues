# Export, restore and the restore drill

A customer can take everything an account holds out of the service and put it back. This page says how the
export works inside, what the tools do, exactly what a restore does not keep, and how to run the drill that
proves the round trip. The API itself is in the [README](../README.md#export).

## The export

`GET /v1/export` walks the account in one fixed order: its namespaces; under each namespace its issues; under
each issue its comments. The walk is an explicit state machine ([`src/core/export.ts`](../src/core/export.ts));
the cursor a page ends with is the walk's whole position, so nothing is held between pages and any server can
go on from any cursor. [`src/entry/export.ts`](../src/entry/export.ts) is the shell that reads.

**Where each thing is read from.** The index shards say *which* namespaces and issues exist (rows in creation
order, shard by shard of the pool). Every item is then read from the object that owns it: a namespace from its
`NamespaceDO`, an issue from its `IssueDO`, comments from the issue's `listComments`. Nothing is read through a
cache. No RPC method was added: the export uses `IndexShard.top`, `IndexShard.summary`, `NamespaceDO.get`,
`IssueDO.get` and `IssueDO.listComments`, all deployed long before.

**Data location.** The account's namespace records and their pool are reached at the account's place; a
namespace's issues, comments and pool at the namespace's place, read from the namespace's own record (never
from the cursor). These are the same stubs every other read uses (`stubOf`), so an export moves data through no
object outside the namespace's jurisdiction. As with every other response, the page itself is assembled and
answered at the edge location nearest the caller.

**A cursor is not trusted.** It is JSON with named fields in base64url, decoded strictly. It names a namespace
and an issue key, never an object: object names are computed from the token's account, so a forged cursor
reaches nothing outside that account. A row whose name is not of this account and namespace ends the page
(`export.unreadable`) instead of being followed.

### Bounds

| Bound | Value | Where |
|---|---|---|
| Items in a page | `per_page`, 1 to 100 | query |
| Bytes of items in a page | 1 MiB (`LIMITS.export_page_bytes`); a page always holds one item, and one item is at most about 786 KiB | `src/core/pool.ts` |
| No new read is begun after | 2,000 ms (`LIMITS.export_page_ms`) | |
| No read is waited for past | 4,000 ms (`LIMITS.export_ms`): every RPC's own bound is cut to what is left | |
| Issues read at once | 10 (`LIMITS.export_batch`), each with the bound, hedge and retry of any issue read | |
| Comments in one read | 100, and 1 MiB of bodies (the comment list's own bound) | |

A read that is not answered ends the page where it stands. If the page holds anything it is answered `200`
with a cursor at the first thing not read; if it holds nothing, `503` with `Retry-After: 1`.
Either way nothing is skipped and nothing is given twice. So a page may hold fewer than `per_page` items, or
none, and still have a next page: go by `Link`.

### What an export is, and is not, consistent about

- **Each item is the latest committed state of its object at the moment its page was built.** It is not a
  snapshot of the account at one instant: pages are built at different times, and writes go on meanwhile.
- **An issue changed while the export runs** appears once, as it was when its page was built.
- **Something created while the export runs** is in the export if its place in the walk was still ahead, and
  absent if the walk had passed it. Within one shard rows are walked in creation order, so a new issue in the
  shard being walked is ahead; one that lands in a shard already finished is not seen.
- **Enumeration is through the list index.** A write the index has not taken yet is not in an export until
  the index has it (the same seconds-long window as lists). The item's *content* never comes from the index.
- **An issue and its comments are read separately.** A comment added between the two reads appears in the
  export though the issue's `comment_count` does not count it yet, and the reverse for one removed.
- To get an export that is a true snapshot: stop writing (or archive the namespaces), wait 60 seconds, export.

### Telemetry

One gateway wide event per page, `op: account.export`, with the cost fields of every other operation
(`cost.do_requests`, `cost.rows_read`, `cost.rows_written`, ...) and:

| Field | Meaning |
|---|---|
| `export.items`, `export.bytes` | what the page held |
| `export.namespaces`, `export.issues`, `export.comments` | the same by kind |
| `export.segments` | steps of the walk taken for this page |
| `export.ended` | why the page ended: `done`, `full`, `time`, `unanswered` |
| `export.phase` | where the walk stands after it: `namespaces`, `issues`, `comments`, `done` |
| `export.skipped` | index rows whose object said it does not exist (also a line `export.skipped` each) |

Nothing here carries a title, a body, a key or a cursor.

**Cost**, derived from the code and not pinned by a test: per page, one shard read per shard segment, one
object read per namespace and per issue, one comment read per 100 comments, and one extra shard read (the
pool-version probe) each time a pool is finished. No rows are written. The cost pins in
`test/ledger/cost.test.ts` did not move.

## The tools

All three read `ISSUES_URL` (or `--base`). None prints a token or a body.

```
ISSUES_TOKEN=<read on *>            node bin/export.ts  --out=account.ndjson
ISSUES_TOKEN=<write and admin on *> node bin/restore.ts --from=account.ndjson [--namespace=name ...] [--at-once=4]
node --env-file=.env bin/drill.ts [--jurisdiction=eu] [--keep]
```

**`bin/export.ts`** writes NDJSON, one object a line: a first line `{"kind":"export","id":...}`, the items as
the API gave them, a `{"kind":"cursor","next":...}` line after each page, and a last line
`{"kind":"end","items":n}`. Each page is appended whole in one write together with its cursor line. A file with
no `end` line is an export that stopped: run the same command again and it goes on from the last cursor line.
A file that exists and is not an export is not written over. Pages are fetched one after another, because each
page's cursor comes from the one before; the parallel reads are inside the service (10 issues at once). A `503`
or a dropped connection is retried five times, a second apart.

**`bin/restore.ts`** refuses a file that has no `end` line. It creates the namespaces (with their
`jurisdiction` and `location_hint`), then the issues, `--at-once` of them at a time (default 4, at most 16),
each followed by its close if it was closed and its comments one after another in order, and archives the
archived namespaces last. Every write carries an `Idempotency-Key` that is a SHA-256 of the export's id and the
thing's name, so the same file restored again creates nothing twice (tested, including into a namespace the
first run archived). It holds the whole file in memory.

### What a restore does not keep

A restore goes through the public API, which does not let a client set these:

| Not kept | After a restore |
|---|---|
| `created_at`, `updated_at` of namespaces, issues and comments | the time of the restore |
| `revision` (and so `ETag`) | starts again: 1 for a create, plus one per close, comment added |
| a comment's `seq` | numbered from 1 with no gaps, in the original order (removed comments leave no gap) |
| that a comment was edited | its `updated_at` equals its new `created_at` |
| a namespace's `creator` | the id of the token that restored |
| the order of lists sorted by `created` or `updated` | follows restore time; issues are restored in parallel |
| idempotency memory | an original `Idempotency-Key` replayed against the restored account is a new request |
| tokens and revocations | not part of an export |

Kept: namespace name (with its casing), state, `jurisdiction`, `location_hint`; issue key (with its casing),
title, body, state, labels, assignee, `creator`; comment order, `author`, body; `comment_count`.

Also true of a restore:

- A namespace or issue that already exists in the target and was not made by this export's restore answers
  `409 conflict` and is reported as a failure; nothing is merged or overwritten.
- A different export file of the same account has a different id: restoring it over an earlier restore
  conflicts in the same way.
- If a restored comment is later removed in the target, restoring the same file again adds it again.
- An account's own place (the jurisdiction on its first token) is the target token's, not the export's.

**Keeping history too** takes an import only an operator can make, and only while a deploy allows it: [`bin/move.ts`](../bin/move.ts) and [production.md](production.md). It is for moving an account whole into another deployment, not for restoring over a living one.

## The restore drill

```
node --env-file=.env bin/drill.ts
```

1. Mints a token for `internal-drill` and one for `internal-drill-restored` with the operator's token.
2. In `internal-drill` makes two namespaces named for the run: 6 issues (casing, labels, a multi-line body with
   non-ASCII text, assignee, creator, one closed with changed labels), 7 comments of which one is then removed
   and one edited, and archives the second namespace. 14 things survive.
3. Exports `internal-drill`, up to six times two seconds apart until the index holds all 14, then once more in
   pages a quarter of the account's size, so the compared export crosses page boundaries.
4. Restores this run's two namespaces into `internal-drill-restored`.
5. Exports that account the same way.
6. Compares the two on every kept field above, by name. Prints each difference, then `IDENTICAL` or
   `NOT IDENTICAL`, and exits 0 only when identical with no failed write.

**Load:** about 70 requests, one or three at a time, and never more than 200: the cap is counted where requests
are sent, and past it nothing is sent and the drill fails. Accounts named `internal-*` are tooling, reported
apart from customers in `bin/q.ts`.

The drill's namespaces stay (the API has no delete). Each run uses new names and compares only its own, and
the page size scales with the account, so the request count stays about the same as runs accumulate.
`--jurisdiction=eu` creates the namespaces in a jurisdiction, which checks the export's reads there against
production; the local runtime does not implement jurisdictions. `--keep` keeps the export files (drill data
only) in a temporary directory and prints where.
