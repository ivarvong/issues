# Issues on Durable Objects: handoff spec

Dec 5, 2026 · @Ivar Vong

## Scope

Build an issue tracker API on Cloudflare Workers and Durable Objects in which every write touches one entity object and at most one index shard, and no shared object sits on a request path whose rate is unbounded. This document is self-contained. It is the complete build instruction, and nothing outside it is needed or authoritative.

### In scope

- Three levels: Account, Namespace, Issue. Namespaces are objects. Issues have comments.
- Bearer token auth with scopes at any of the three levels.
- Create, read, edit, close and reopen issues. Add, edit and remove comments.
- List, filter, count and paginate issues in a namespace. List namespaces in an account.
- Export everything an account holds, a page at a time, in a form that can be restored.
- A per-namespace pool of index shards that grows without moving rows.
- Telemetry and tests that verify the touch ledger and the invariants.

### Out of scope

- Deleting issues or namespaces. Issues close. Namespaces archive.
- Sequential issue numbers, cross-namespace lists, search, labels as entities.
- Cold storage and compaction. The rules for it are recorded so nothing built now blocks it.
- Queues, KV, D1 and any non-Cloudflare service.

### Phases

| Phase | Delivers |
| --- | --- |
| 1 | Functional core and the interleaving checker, with no Durable Object code |
| 2 | `IssueDO`, `IndexShard`, gateway and cached list on a fixed pool of two shards |
| 3 | Tokens and `NamespaceDO` |
| 4 | `AccountDO`, pool growth, sealing, random placement, revocation |
| 5 | Telemetry attributes, invariant queries, canary, audit call, export |

Each phase has acceptance checks in the Build phases section. Do not start a phase until the previous one passes.

## Architecture

&#91;embedded content: architecture · 3 entrypoints, 4 Durable Object classes\]

Each issue and each namespace is one Durable Object, reached directly by name. That object is the system of record. Lists are served from pools of index shards, which hold a small derived row per entity and are read through Workers Cache. Config is read through a long-lived cache with defaults, so request paths never wait on a shared object.

### Why it is shaped this way

- **Direct addressing** makes reads and writes independent of everything except the one entity. Most traffic never touches an index.
- **Entity first, index second** means the index can lag or fail without losing data, and a listed entity always exists.
- **Pools of at least two shards, placed at random,** mean no single index object can block a write and growth needs no data movement.
- **Workers Cache with request coalescing** bounds shard read load by concurrency, not by the number of readers.
- **A cached control plane with defaults** keeps the data plane working when config is unavailable.
- **A fixed touch ledger** makes the scaling argument arithmetic: per-object load depends on pool size and limits, never on the number of entities.

## Terms

The design is a virtual-actor system of record per entity, with asynchronously maintained secondary indexes read by scatter-gather behind a cache with bounded staleness, and a statically stable control plane. Use the standard term in code comments and the house term in identifiers.

| House term | Standard term | Meaning here |
| --- | --- | --- |
| `IssueDO` | Virtual actor, aggregate | One Durable Object per issue, holding fields and comments |
| System of record | System of record | The only place an issue can be changed |
| Index shard | Partitioned secondary index | A Durable Object holding list rows for the issues homed there |
| Pool | Partition set | The index shards of one namespace, never fewer than two |
| Home shard | Partition assignment | The one shard holding an issue's row, chosen at its first put and kept for life |
| Index sync | Transactional outbox | Issue commits first, then its row is sent, tracked by `indexed_revision` |
| Revision | Version for optimistic concurrency | Counter bumped on every change to an issue |
| Create token | Idempotency key | Makes a retried create return the original result |
| Fan-out | Scatter-gather | A list reading every shard in the pool and merging |
| Placement | Random partition assignment | A new row's home is one writable shard chosen at random |
| Pool record | Membership view with an epoch | Versioned list of a pool's listable and writable shards |
| Collapsing | Request coalescing | Concurrent cache misses share one execution |
| Control plane | Control plane, static stability | `AccountDO` and `PoolDO`, read through a long-lived cache with defaults |
| Touch ledger | Per-operation fan-out budget | The table of which objects each operation may touch |

## Rules

Every change must keep these. If a task seems to require breaking one, stop and ask.

1. **No coordinator on an unbounded path.** Creating, reading, editing or commenting on an issue may call only that issue's `IssueDO` and index shards. It may read control-plane data only through a cache, never by calling a per-account or per-namespace object directly.
2. **Direct addressing.** Every customer-addressable object is reached by `idFromName` on a name computed in the Worker. An account's ID is in the token and a namespace is addressed by its name, so neither needs a lookup. An issue is addressed by its namespace's ID, which is in the cached namespace record every issue request already read: no request gained an object call for it.
3. **IDs are permanent, and an object's name is made of them.** Account IDs, namespace IDs and issue keys never change, and neither does the normalize function.
4. **Uniqueness is `idFromName`.** The object's own row decides whether a name is taken. No index is consulted.
5. **One system of record.** Only `IssueDO` and `NamespaceDO` hold authoritative state. Index rows and cached responses are derived.
6. **Entity first, index second.** A write commits in the entity before any shard is called.
7. **A pool is never one shard.** At least two writable shards per pool.
8. **Nothing moves when a pool grows.**
9. **Lists read every writable shard.** A shard accepts new rows only after every existing shard has acknowledged the pool version that lists it.
10. **Stale is stated.** Every cached response has a written staleness bound, and its headers are derived from that bound.
11. **One alarm, for one purpose.** An entity arms a Durable Object alarm when a row leaves for its shard and cancels it when the shard confirms. If the confirmation never comes, the alarm sends the row again, at waits that double with the age of the change, for at most an hour. Nothing else uses alarms. (Until 2026-12-05 this rule was "no alarms", and a lost put stayed unlisted until a request happened to touch the entity. Only the entity knows its row was never confirmed, so only the entity can repair it.)
12. **Immutable or mutable, never both.** R2 objects and `newUniqueId` objects are write-once and may be cached forever. Anything that changes lives in an `idFromName` object.
13. **The ledger is the contract.** An operation may touch only what the touch ledger allows, and tests enforce it.
14. **Cloudflare only.** Workers, Durable Objects, Workers Cache, R2, Pipelines and Workers Observability.
15. **No collection in an entity.** No Durable Object holds a collection that grows with the number of its children. Every such collection is a pool of index shards. An entity's object holds only that entity. Comments inside `IssueDO` are the one accepted exception.
16. **Every shared object is bounded.** An index shard seals at its byte cap. Config records have fixed maximum sizes. Isolate-memory caches have a maximum entry count with eviction.

## Anti-patterns

Each of these looks reasonable and breaks a rule. Do not introduce any of them, including as a temporary measure. If a task seems to need one, stop and ask.

### Coordination and addressing

| Do not | Why it fails here | Do instead |
| --- | --- | --- |
| Put a per-namespace or per-account object on an issue request path: a counter, registry, lock or existence check | It caps the whole namespace at one object's throughput and makes it a single point of failure | Call only the entity and index shards. Read shared data through `ConfigEntry` |
| Allocate sequential issue numbers | A dense ordered sequence needs one counter per namespace | Customer key or UUID through `idFromName` |
| Look something up before addressing an entity: a name-to-ID map, a directory, a shard lookup for a read | Adds a dependency and a round trip to every request | Compute the name in the Worker from the token and URL |
| Use `newUniqueId` for anything a customer addresses | The ID cannot be derived from a name, so a lookup is required | `idFromName` for entities. `newUniqueId` only for internal write-once objects |
| Rename an entity in place | The address is a function of the name | A new name is a new object |
| Call `NamespaceDO` or `AccountDO` directly from an issue path | Bypasses the cache and the defaults that keep the data plane independent | Go through `ConfigEntry` |

### State and collections

| Do not | Why it fails here | Do instead |
| --- | --- | --- |
| Store a list of children in a parent object: issues in `NamespaceDO`, namespaces in an account object | One object grows without bound and takes every create | A pool of index shards |
| Check uniqueness or existence against an index | The index is derived and may lag | The entity's own row decides |
| Write the index before the entity, or write both independently from the Worker | A failure leaves a listed row with no entity, or two copies that disagree | Entity commits, then the entity sends its row |
| Send index writes from the Worker in `waitUntil` | Nothing durable records that the write is owed | The entity tracks `indexed_revision` and retries |
| Decide which write wins by timestamp | Clocks differ between objects | Compare revisions |
| Keep several versions of a row across shards and deduplicate on read | Filters, paging and counts each see only one version and return wrong results | One home shard, for life |
| Use alarms for anything but the index retry | It hides work from the request that caused it | The one exception is rule 11 |
| Put decision logic in a Durable Object class, or read the clock or random numbers in `core` | The checker cannot explore it and tests cannot replay it | Pure transition functions with `now` and random values passed in |

### Pools and lists

| Do not | Why it fails here | Do instead |
| --- | --- | --- |
| Run a pool with one shard | That shard can block every write to the pool | At least two writable shards |
| Place rows by `hash(key) % n`, consistent hashing or key ranges | Changing the shard count then moves rows or needs a split protocol | Random placement with the home shard stored in the entity |
| Pick the least loaded shard across the whole pool | Every isolate holds the same stale view and picks the same shard | One writable shard chosen at random |
| Open a new shard for writes in one step | A lister with an older pool record misses its rows | Listable first, acknowledged by every shard, then writable |
| Return a partial list when a shard fails | Callers cannot tell that rows are missing | Fail the request and let `stale-if-error` serve the last good page |
| Page with `page=N` or an offset | Cost grows with depth and pages shift under writes | Keyset cursor from the last row |
| Compute a count by scanning rows | Cost grows with the pool | No counts, or per-shard counts kept in the same transaction as the row, at one more row written on every write |

### Caching and storage

| Do not | Why it fails here | Do instead |
| --- | --- | --- |
| Cache a mutable response without a stated bound | Staleness becomes unbounded by accident, most often through `stale-if-error` | Derive every header from a written bound |
| Use `s-maxage`, `must-revalidate` or `proxy-revalidate` | They switch off stale serving | `max-age` with explicit stale windows |
| Rely on purge for correctness | Purge is rate limited and not guaranteed immediate | Purge is an optimization. The TTL is the guarantee |
| Pass the client's query string through to a cached entrypoint | The query string is part of the cache key and its order matters, so one list is cached many times, and a parameter the gateway did not check reaches the fan-out | Build the canonical path in the gateway: named parameters in one fixed order |
| Send `Authorization` to a cached entrypoint, or expose one publicly | The request bypasses the cache, or private data is served without auth | Authenticate in the gateway, then call through `ctx.exports` |
| Use the Cache API in place of Workers Cache | It does not coalesce concurrent requests | Cached entrypoints |
| Overwrite an R2 object, or use a key such as `latest` | The response can then never be cached forever | Write-once keys. The changing pointer lives in a Durable Object |

### Auth, telemetry and process

| Do not | Why it fails here | Do instead |
| --- | --- | --- |
| Look tokens up in a store on each request | Puts shared state on every request path | Verify the signature. Only revocation is fetched, through the cache |
| Take the account from the URL or a display name | It can be forged or renamed | The `account_id` claim |
| Log tokens, bodies or free-text errors | Leaks secrets and cannot be queried | Token ID, fixed outcome values, structured attributes |
| Call a Durable Object with `fetch`, or pass data outside RPC return values | It escapes the touch set and the trace | RPC methods that return `outcome` and `touched` |
| Treat a load test as proof | It shows one run, not every interleaving | Touch-set tests, the interleaving checker, invariant queries |
| Change the design when a platform experiment fails | The fallback may weaken a guarantee someone depends on | Report the result and wait |

## Hierarchy and addressing

There are three levels. An account and a namespace each have a permanent ID, and every object's name is made of IDs, so nothing an operator or a customer may want to call differently one day is part of where its data lives.

| Level | Identity | Authoritative object | Listed through |
| --- | --- | --- | --- |
| Account | `account_id`, minted when an operator creates it, in the token. Its name is a label | `AccountDO`, on no request path | not listable |
| Namespace | `namespace_id`, minted by its `NamespaceDO` at create. Its name is the address it is found under | `NamespaceDO` | the account's namespace pool |
| Issue | customer-supplied key, or a v4 UUID, within its namespace's ID | `IssueDO` | the namespace's issue pool |

### Durable Object names

| Class | `idFromName` argument |
| --- | --- |
| `AccountDO` | `{account_id}` |
| `NamespaceDO` | `{account_id}/{namespace}` |
| `IssueDO` | `{namespace_id}/{key}` |
| `IndexShard`, issues of a namespace | `{namespace_id}/{n}` |
| `IndexShard`, namespaces of an account | `{account_id}/{n}` |
| `PoolDO` | `{namespace_id}` or `{account_id}`: the pool whose record it holds |
| `FlagReplicaDO` | `flags-0`, `flags-1`, `flags-2` |

`{namespace}` and `{key}` are always the normalized forms. `{n}` is a decimal shard number starting at 0. An ID is 128 random bits in base32 after `acct_` or `ns_`; the reserved accounts `internal-*` (canary, smoke, drills) are their own IDs. Each class has names of its own, so a name does not repeat its class, and nothing in it is a version: no change may ever give an existing object a new name ([docs/migrations.md](docs/migrations.md)), and `schema.lock` records what the names are. Each object is created in its jurisdiction: a namespace's issues and shards in the namespace's, the account's objects in the account's (the `jurisdiction` claim).

### Names

- **Names are case-insensitive and case-preserving.** `Fix-Login`, `fix-login` and `FIX-LOGIN` are the same issue. The casing given at creation is stored and returned.
- **Validate first, then fold.** Reject the raw input unless every character is in `A-Z a-z 0-9 . _ -`. Only then lowercase it. Do not apply Unicode normalization, because it would let look-alike characters alias ASCII names.
- **Namespace name:** 1 to 64 characters. **Issue key:** 1 to 128 characters. A v4 UUID is generated when the client supplies no key.
- **Reserved characters:** `/`, `#` and `:` are outside the allowed set, so names cannot collide across levels. An ID can hold none of them either.
- **One implementation,** in `core/names.ts`, used by the gateway, token scopes, cache paths and telemetry. Nothing else lowercases or compares names.
- **The function never changes for an existing name.** A later version may accept more characters, but it must return the same result for every name valid today. The allowed set can be widened and never narrowed.
- **Renames are not built, and there is room for them.** Only `NamespaceDO` is addressed by a namespace's name, and everything under the namespace by its ID, so a rename would claim the new name with the old ID and leave the old one pointing at it: no issue moves. An issue's key is its identity and is not renamed.

### The identity row

Each entity stores who it is in a row that is written once and never changed. The address says which object this is. The identity row is the object's own record of that, and the two must always agree.

- **Written once.** Identity is the identity columns of the entity's one row (a table of its own would cost every create two more rows written; [`docs/sql.md`](docs/sql.md) has the schema as it is, and the blocks below are the original sketch). The row is replaced whole by every write, with the identity it was loaded with: no transition after create changes the identity it is given.
- **Existence is the identity row.** An entity exists if and only if that row is present. "Is this name taken" is answered by nothing else.
- **Atomic claim.** Create checks for the row and inserts it in one synchronous transaction, with no `await` between the check and the insert.
- **Address check.** Create receives the IDs and the key. Before writing, the object recomputes its own name from them and confirms that `idFromName` of that name equals its own ID. On a mismatch it returns `conflict` and writes nothing. This stops a caller bug from storing one identity at another address.
- **Original casing is display only.** `display_key` is returned in responses and carried in index rows as `display_id`. It is never used to address, compare, authorize or build a cache key.
- **A second create never alters identity.** The same key in any casing with the same token returns the stored issue with its original `display_key`. A different token returns `conflict`.
- **Reads of a missing name write nothing.** Schema creation happens on the first successful create, never in the constructor and never on a read. A probe for a name that does not exist must leave the object with empty storage.
- **Identity is never removed.** There is no `deleteAll` call in an entity class.

Checks to add to the phases:

- [ ] The checker asserts that the identity row is unchanged by every transition after create.
- [ ] A test creates `Fix-Login`, then reads, patches and re-creates it as `fix-login` and `FIX-LOGIN`, and sees one issue whose `display_key` is still `Fix-Login`.
- [ ] A test calls `create` on one object with another name's fields and gets `conflict` with nothing stored.
- [ ] A test reads 1,000 names that do not exist and confirms none of those objects has stored data.
- [ ] A test rejects names containing non-ASCII letters, `/`, `#` or `:`.

### Namespaces are objects

- A namespace is created explicitly and must exist before issues can be created in it.
- The gateway learns that a namespace exists, and whether it is archived, from a cached read of its record. It never calls `NamespaceDO` on an issue request.
- The cached namespace record uses `max-age=2, stale-while-revalidate=3, stale-if-error=3600` (`CACHE_NAMESPACE` in `src/settings.ts`), and each isolate decides by its own copy for up to 25 seconds (`LIMITS.trust_ms`, as for the revocation record), reading it again behind the answer once it is 1 second old. A not-found answer is cached for 5 seconds (`max-age=5`) and kept by an isolate for 5 more (`MEMO_MS`), not 25: a namespace that was just created must not be refused for 30 seconds by the isolates that saw it missing.
- **Stated bound:** archiving a namespace stops issue writes within about 30 seconds (25 + 2 + 3; about 6 on a busy isolate), and so does un-archiving let them in again. A new namespace is usable everywhere within about 10 seconds (5 + 5).
- **When the record cannot be read:** `stale-if-error=3600` serves the last copy for an hour, and an isolate uses its own last copy for up to an hour after that. An archive that had not spread when the outage began is not in force for up to 2 hours.
- `NamespaceDO` and the account's namespace pool follow the same entity-first, index-second pattern as issues.

## Auth tokens

Tokens are stateless signed bearer tokens. Verifying one on a warm isolate performs no I/O. Revocation is the only stale part, and it takes effect within about 30 seconds while its record can be read (up to 2 hours when it cannot: see below).

### Format

`iss_v6.{kid}.{claims}.{mac}`

- `kid` names the signing key. Keys are Worker secrets `TOKEN_KEY_{kid}`.
- `claims` is base64url of a JSON object.
- `mac` is base64url of HMAC-SHA256 over `iss_v6.{kid}.{claims}`.

| Claim | Type | Meaning |
| --- | --- | --- |
| `token_id` | string | Token ID, a v4 UUID |
| `ancestors` | string array | The IDs of the tokens it descends from, oldest first. Empty for a root (a token minted by a magic token). At most 8 |
| `account_id` | string | Account ID. The account's name is in no token: it is read with the revocation record, for logs and `GET /v1/tokens/self` |
| `jurisdiction` | string | `eu`, `us`, `fedramp`, or empty. Where the account's objects live, and the default for its namespaces. Set only when a magic token mints a root, and inherited unchanged |
| `location_hint` | string | A location hint, or empty. Best effort, set and inherited like `jurisdiction` |
| `scope` | string | `*`, `{namespace}` or `{namespace}/{key}`, normalized |
| `actions` | string array | Any of `read`, `write`, `admin`, `mint` |
| `issued_at` | number | Issued at, milliseconds |
| `root_issued_at` | number | `issued_at` of its root, milliseconds, copied unchanged at every mint. A root's is its own `issued_at` |
| `expires_at` | number | Expiry, milliseconds, on a whole second (the second of issue plus the lifetime, or the minter's expiry when that is sooner; see Minting). At most 90 days after `issued_at` |

Claims with `root_issued_at` after `issued_at`, or a root whose `root_issued_at` is not its `issued_at`, are not accepted.

### Authorization

Each request has a resource path: empty for account-level calls, `{namespace}` for a namespace, `{namespace}/{key}` for an issue. A token allows the request when its `actions` contains the endpoint's action and one of these holds:

- `scope` is `*`.
- `scope` equals the resource path.
- The resource path starts with `scope` followed by `/`.

Account-level calls require `scope` of `*`.

### Verification

1. Split the token, look up the key by `kid`, and verify the MAC with a constant-time comparison.
2. Reject if `expires_at` has passed.
3. Reject if `token_id` or any of `ancestors` is in the account's revocation record, or `root_issued_at` is strictly before its `revoked_before`. The token's own `issued_at` is not consulted: a child minted by a revoked token, at any time and through any stale copy of the record, is revoked with it.
4. Apply the authorization check.

Keep verified claims in an isolate-level map keyed by SHA-256 of the token, for at most 5 minutes or until `expires_at`. Step 3 still runs on every request.

**A read of one thing does not wait for step 3 before it starts.** Steps 1, 2 and 4 need no I/O and always run first: a request with no token, a bad or expired one, or one whose scope or actions do not cover it starts nothing. Step 3 needs the revocation record, and an isolate that holds no copy of it recent enough to decide by (it is new, or was idle past `LIMITS.trust_ms`) has to wait for one. For `GET` of an issue, of an issue's comments and of a namespace, the gateway does not hold the read back for that wait: it starts the read at once, alongside it, and releases the answer only when step 3 has passed. If the token is revoked, or the record cannot be read, the read's answer is thrown away unseen and the response is the `401 token_revoked` or `503 unavailable` every other request gets: same status, body and headers, returned when the revocation answer arrives and not when the read does. So a revoked token can cause one object read whose answer nobody sees, and nothing else. Writes and lists wait for step 3 before they start anything: a write must not happen, and a list started ahead could be a fan-out to every shard. Measured before the change: the wait cost a read 21 to 31 ms on an isolate idle for 32 to 72 s, and about 120 ms on a new isolate.

### Minting

`POST /v1/tokens` with `{account_id?, scope, actions, ttl_seconds, jurisdiction?, location_hint?}`. `ttl_seconds` is 1 to 7,776,000 (90 days). `jurisdiction` and `location_hint` are accepted only from a magic token.

- **Magic tokens:** the secret `MAGIC_TOKEN_HASHES` holds SHA-256 hashes of root tokens. A magic token may mint any token for any account that exists (`404` for one that does not); `POST /v1/accounts` creates one. The reserved accounts `internal-*` exist without being created. Compare hashes in constant time.
- **Ordinary tokens** need `mint`. The new token must have the same `account_id`, a scope equal to or inside the minter's, actions that are a subset of the minter's, and an expiry no later than the minter's. Expiries round down to a whole second from each token's own issue time, so the bound is judged before rounding: if `issued_at + ttl_seconds` passes the minter's `issued_at` plus its lifetime (its `expires_at` less the start of its issue second) by less than one second, the new token is minted with the minter's `expires_at`; by one second or more it is `403 forbidden`, as is any other excess. The claims carry only the minter's expiry, which is already no later than any ancestor's, so this is the only expiry bound.
- Every mint, an operator's included, is recorded in the account's `AccountDO` (`recordMint`) before the token is returned. Order: draft the claims, sign, record, answer. A record that fails or is not answered within `LIMITS.rpc_config_source_ms` is `503` with `Retry-After: 1`, and the signed token is dropped: no token is ever handed out unrecorded. A record that landed after its bound lists a token nobody holds, which grants nothing and leaves the list when it expires. Record `token_id`, `account_id`, `scope` and the minter's `token_id` as span attributes.

### Revocation

- `POST /v1/tokens/revoke` with `{token_id}` or `{before}`. Requires `admin` with scope `*`.
- `{token_id}` covers that token and every token that lists it in `ancestors`.
- `{before}` is an ISO 8601 timestamp with a zone, read to the millisecond; a number is `400`, as is a time more than 60 seconds ahead; a time slightly ahead is taken as now. It covers every token whose `root_issued_at` is strictly before it. Rotation: mint a replacement root, revoke `before` its `issued_at` (returned at mint). The replacement's family lives and every family rooted earlier ends. `before` is exclusive and root issue times are not unique (nothing makes them so): two roots issued in the same millisecond carry the same `root_issued_at`, that time as `before` keeps both families, and any later time ends both. They are separated by `token_id` only. The mint response carries `issued_at`, so an operator can see that two are equal.
- The mint response carries `issued_at` and `expires_at`, and the revoke response `revoked_before`, as ISO 8601 timestamps.
- `AccountDO` stores `revoked_before` (milliseconds, only ever raised) and a table of revoked `token_id` values with their expiry. Expired entries are dropped on later writes. The table holds at most 1,000 entries (`LIMITS.max_revoked`): a revoke past that is `409 revocation_limit`, and revoking by time still works.
- The record carries a `version` that rises with every revoke. An isolate never replaces the copy it holds with one of a lower version: a read that began before a revoke and lands after it changes nothing. The namespace record is ordered the same way, by the namespace object's `revision`.
- The gateway reads the record through a cached entrypoint with `max-age=2, stale-while-revalidate=3, stale-if-error=3600` (`CACHE_REVOCATIONS` in `src/settings.ts`), and also decides by its own copy for up to 25 seconds (`LIMITS.trust_ms`), reading it again behind the answer once it is 1 second old: 30 seconds in all, and about 6 on a busy isolate. When the record cannot be read, `stale-if-error` serves the last copy for an hour and an isolate uses its own last copy for up to an hour after that, so a revocation that had not spread can stay out of force for up to 2 hours.
- After a revoke, purge the record's cache tag, best effort.

### When the revocation record cannot be read

- With a cached copy up to 1 hour old: keep serving.
- With nothing cached, or a copy older than 1 hour: answer `503`.

### Seeing a token, listing tokens

- `GET /v1/tokens/self`: any valid token, no action needed. Answers the token's own claims (`token_id`, `account_id`, `account_name`, `scope`, `actions`, `issued_at`, `expires_at`, `root_issued_at`, `jurisdiction`, `location_hint`, `parent`, `ancestors`), never the token. It reads nothing beyond the verification above: a revoked or expired token gets the usual `401`.
- `GET /v1/tokens`: `admin` with scope `*`. The account's record of its mints, unexpired only, in mint order (`issued_at`, then `token_id`), `per_page` 1 to 100 (default 30) and an opaque `after` from the `Link` header. Each item: `token_id`, `parent`, `scope`, `actions`, `issued_at`, `expires_at`, `revoked` and `revocation` (`{by: "token_id", token_id, revoked_at}` naming the token itself or the ancestor whose revocation covers it, `{by: "before", before}` for the mark, or `null`). `revoked` is judged from the revocation record read in the same object call, exactly as step 3 judges a presented token.
- The record holds no token and no hash of one. One row per mint, keyed by `(issued_at, token_id)`, with an index on `expires_at`; each mint drops at most `LIMITS.minted_tidy` (100) expired rows.
- Every mint since the account was created is recorded, so the list is complete.

## Durable Object interfaces

There are six classes: the five below, and `FlagReplicaDO`, which holds a replica of the global feature-flag ruleset and is described in [docs/flags.md](docs/flags.md). All calls between Workers and Durable Objects are RPC methods, and every method returns an `outcome` from a fixed set plus the list of objects it touched.

This surface is a public API with version skew: an object can run the code of the previous deploy for up to five minutes after a deploy. So a method or a message kind is added in one deploy and called in the next, and `bin/rpc-lock.ts` (run by `bin/ship.sh` against `rpc.lock`) refuses a deploy that does both. `FlagReplicaDO` is on the RPC library ([docs/rpc.md](docs/rpc.md)): one wire method, a message ADT decoded on both sides, a typed `unsupported` reply, a policy of bounds on every call. The four classes below move to it later.

```ts
type Outcome =
  | 'ok' | 'conflict' | 'not_found' | 'precondition_failed'
  | 'stale_revision' | 'archived' | 'key_reused';

type Touched = { cls: string; name: string }[];

interface Row {
  id: string;            // normalized key, or normalized namespace name
  display_id: string;    // casing as given at create, for display only
  revision: number;
  created_at: number;    // ms
  updated_at: number;    // ms
  state: string;         // issues: open | closed. namespaces: active | archived
  title: string;
  creator: string;
  assignee: string | null;
  comment_count: number;
  labels: string[];
}
```

### IssueDO

```ts
create(i: { account_id; namespace_id; namespace; key; display_key; create_token; hash; creator;
            title; body; labels; assignee; shards: string[]; archived; await_index })
  : { outcome; issue?; indexed: boolean; touched }
get(): { outcome; issue?; touched }
patch(i: { op; hash; if_revision?: number; change: { title?; body?; state?; labels?; assignee? };
           shards: string[]; archived; await_index })
  : { outcome; issue?; indexed: boolean; touched }
addComment(i: { op; hash; author; body; archived; await_index }): { outcome; comment?; touched }
editComment(i: { op; seq; body; archived }): { outcome; comment?; touched }
removeComment(i: { op; seq; archived; await_index }): { outcome; touched }
listComments(i: { after: number; limit: number }): { outcome; comments; more: boolean; touched }
audit(i: { shard; revision }): { verdict; revision; indexed_revision }   // NamespaceDO has it too
```

`shards` holds the one shard the gateway chose (empty when the pool record has none writable); the entity uses it only when it has no home yet. `op` is the request's `Idempotency-Key` (or one made up for it) and `hash` identifies the request, so the same key with a different request is `key_reused`. Every method is idempotent, so the runtime may run it twice. Calls also carry the gateway's request id and the fault rules armed for the request ([docs/chaos.md](docs/chaos.md)).

```sql
-- Written once at create. Never updated, never deleted.
CREATE TABLE identity (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  account_id TEXT NOT NULL, namespace_id TEXT NOT NULL,
  namespace TEXT NOT NULL,             -- what the namespace was called at create, for the event row
  key TEXT NOT NULL,                   -- normalized
  display_key TEXT NOT NULL,           -- casing as given at create
  create_token TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Mutable state.
CREATE TABLE issue (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  updated_at INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL,
  state TEXT NOT NULL,                 -- 'open' | 'closed'
  labels TEXT NOT NULL,                -- JSON array
  assignee TEXT,
  comment_count INTEGER NOT NULL DEFAULT 0,
  next_comment_seq INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL,
  shard TEXT,                          -- home shard name, set once
  indexed_revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE comment (
  seq INTEGER PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
```

### IndexShard

```ts
put(i: { shard; row: Row }): { outcome; pool_version; load: { writes_per_s; bytes }; rows; touched }
top(i: { shard; q: { order: 'created' | 'updated'; dir: 'asc' | 'desc';
                     filter: { state?; label?; assignee?; creator?; since? };
                     after?: [number, string]; limit: number } })
  : { outcome; rows: Row[]; version; pool_version; touched }
summary(i: { shard }): { outcome; version; pool_version; rows; writes_per_s; writable: boolean; touched }
setPool(i: { shard; pool_version: number; writable: boolean }): { outcome; touched }
```

```sql
CREATE TABLE row (
  id TEXT PRIMARY KEY, display_id TEXT NOT NULL, revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  state TEXT NOT NULL, title TEXT NOT NULL, creator TEXT NOT NULL,
  assignee TEXT, comment_count INTEGER NOT NULL, labels TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX by_created ON row (created_at DESC, id);
CREATE INDEX by_updated ON row (updated_at DESC, id);
CREATE TABLE label (
  label TEXT NOT NULL, created_at INTEGER NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY (label, created_at, id)
) WITHOUT ROWID;
CREATE TABLE count (state TEXT PRIMARY KEY, n INTEGER NOT NULL);
CREATE TABLE meta (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  version INTEGER NOT NULL, pool_version INTEGER NOT NULL, writable INTEGER NOT NULL
);
```

A shard created by its first call starts with `version = 0`, `pool_version = 0`. Shards numbered 0 and 1 start with `writable = 1`. All others start with `writable = 0`. There is no `remove`: a row stays in its home shard for the life of its entity, replaced only by newer revisions.

### NamespaceDO

```ts
create(i: { account; namespace; display_name; create_token; hash; creator; place; shards: string[] })
  : { outcome; namespace?; indexed: boolean; touched }
get(): { outcome; namespace?; touched }
patch(i: { op; hash; if_revision?: number; archived?: boolean; shards: string[] })
  : { outcome; namespace?; indexed: boolean; touched }
```

Its storage is one row with the same outbox columns as `issue`: `revision`, `shard`, `indexed_revision`. It reuses the index sync code unchanged. `place` (jurisdiction and location hint) is set at create and never changes.

### AccountDO

```ts
create(i: { name; create_token; hash }): { outcome; created: boolean; name; created_at; touched }
getRevocations(): { outcome; name; version: number; revoked_before: number; revoked: string[]; touched }
revoke(i: { token_id?: string; before?: number }): { outcome; touched }   // before: milliseconds
recordMint(i: { minted: Minted }): { outcome; touched }                    // idempotent: one row per token id and issue time
listTokens(i: { after: Option<{ issued_at; token_id }>; limit: number }): { outcome; tokens: Minted[]; more; revoked_before; revoked: { token_id; at }[]; touched }
```

It also holds the account's feature-flag overrides: `getFlagOverrides()` and `setFlagOverrides({ if_version, flags })`, a whole-document replace on the version read ([docs/flags.md](docs/flags.md)). An account that was never created answers `not_found` to `recordMint`, so no token of one is ever handed out.

### PoolDO

One object per pool, named by the pool: it holds that pool's record and grows it. A shard finds it from its own name, `{pool}/{n}`, and no object holds the records of more than one pool, so nothing here grows with the number of namespaces.

```ts
getPool(): { outcome; record: PoolRecord; touched }
grow(i: { seen_version: number }): { outcome; record: PoolRecord; touched }
seal(i: { shard }): { outcome; record: PoolRecord; touched }

interface PoolRecord {
  version: number;
  listable: string[];   // shard names
  writable: string[];   // subset of listable
  growth:               // what a growth in progress still waits for
    | { t: 'stable' }
    | { t: 'announcing' | 'opening'; fresh: string[]; pending: string[] };
}
```

A pool with no stored record has version 0 and shards 0 and 1, both listable and writable.

## HTTP API

All paths are under `/v1`, take `Authorization: Bearer {token}`, and return JSON. The account comes from the token and never appears in a path.

### Endpoints

| Method and path | Action | Purpose |
| --- | --- | --- |
| `POST /tokens` | `mint` | Mint a token |
| `POST /tokens/revoke` | `admin`, scope `*` | Revoke by `token_id` or by issue time |
| `GET /tokens/self` | none | The presented token's claims |
| `GET /tokens` | `admin`, scope `*` | List the account's unexpired tokens |
| `GET /namespaces` | `read`, scope `*` | List namespaces |
| `PUT /namespaces/{namespace}` | `admin` | Create a namespace if absent |
| `GET /namespaces/{namespace}` | `read` | Read a namespace |
| `PATCH /namespaces/{namespace}` | `admin` | Archive or unarchive |
| `GET /namespaces/{namespace}/issues` | `read` | List, filter, count |
| `POST /namespaces/{namespace}/issues` | `write` | Create with a generated UUID |
| `PUT /namespaces/{namespace}/issues/{key}` | `write` | Create with a customer key if absent |
| `GET /namespaces/{namespace}/issues/{key}` | `read` | Read an issue |
| `PATCH /namespaces/{namespace}/issues/{key}` | `write` | Edit, close, reopen |
| `GET /namespaces/{namespace}/issues/{key}/comments` | `read` | List comments |
| `POST /namespaces/{namespace}/issues/{key}/comments` | `write` | Add a comment |
| `PATCH /namespaces/{namespace}/issues/{key}/comments/{seq}` | `write` | Edit a comment |
| `DELETE /namespaces/{namespace}/issues/{key}/comments/{seq}` | `write` | Remove a comment |
| `GET /export` | `read`, scope `*` | Everything the account holds, a page at a time ([docs/export.md](docs/export.md)) |
| `GET`, `PUT /flags` | operator | The global feature-flag ruleset ([docs/flags.md](docs/flags.md)) |
| `POST /accounts` | operator | Create an account: `{name, jurisdiction?, location_hint?}`, `Idempotency-Key` required. Answers its `account_id` |
| `POST /accounts/{account_id}/import` | operator | One step of an import; `403` unless the deploy has `IMPORT=on` ([docs/production.md](docs/production.md)) |
| `GET /accounts/{account_id}/namespaces/{namespace}/audit` | operator | Compare one page of one index shard with its entities (see Canary and audit) |
| `GET`, `PUT /accounts/{account_id}/flags` | operator | One account's flag overrides |
| `GET`, `PUT`, `DELETE /faults` | operator | The fault rules; `DELETE` is the kill switch ([docs/chaos.md](docs/chaos.md)) |

There is no `DELETE` for issues or namespaces. "Operator" is a magic token: it creates accounts, mints for any of them, and uses the endpoints marked so, and any other token gets `403` there. A known path with another method is `405` with `Allow`, `HEAD` and `OPTIONS` included: the service sends no CORS headers.

### Headers

| Header | Direction | Meaning |
| --- | --- | --- |
| `Idempotency-Key` | request | 1 to 128 characters. Required on every create, where it is stored as the create token. Accepted on every other write, so a client can send one on every write: on a patch or a comment add it makes a retry a replay; on a comment edit or remove it is checked like any other and changes nothing, because both are idempotent as they are. Refused (`400`) on reads, token mint and revoke, and the operator endpoints |
| `If-Match` | request | Optional on `PATCH` of an issue or a namespace: the quoted revision the client last saw (`*` matches any). Required on the operator's flag and fault writes. Refused elsewhere, a create included |
| `If-None-Match` | request | Optional on `GET`. Returns `304` when unchanged. Accepted on a create, where it adds nothing |
| `ETag` | response | The quoted revision of an issue or a namespace, or the version hash of a list |
| `X-Request-Id` | response | On every answer: a v4 UUID, the `request_id` of the request's wide event |
| `Link` | response | `rel="next"` with the next cursor, when more rows exist |
| `Retry-After` | response | `1`, on every `503` |

**Nothing about the inside is said to a customer.** Whether a write's row was indexed when it was answered (`X-Indexed`), the build that answered (`X-Build`) and the fault rules armed (`X-Fault-Armed`) are on answers to an operator's token and to the `internal-*` accounts, whose tools read them, and on the wide event. No other header or body names an object, a shard, a pool or a version of the service (`test/api/exposure.test.ts`).

A header an endpoint does not take is a `400` that names it, as an unknown field is.

### List parameters

`state` (`open`, `closed`, `all`; default `open`), `labels` (one label), `assignee`, `creator`, `sort` (`created` or `updated`; default `created`), `direction` (`asc` or `desc`; default `desc`), `since` (ISO time: updated at or after it, with either `sort`), `per_page` (1 to 100; default 30), `after` (opaque cursor, valid only for the query that produced it). A list carries no counts. The only one the index could give for nothing was an estimate of every issue ever made, whatever its state and the filters; an exact one would cost more rows written on every write, or a scan. The namespace list takes the same parameters except `labels` and `assignee`, with `state` `active`, `archived` or `all` (default `all`). Any other parameter is a `400` that lists the known ones.

### Status codes

| Code | Outcome | When |
| --- | --- | --- |
| `200`, `201`, `204` | `ok` | Success. A replayed create, comment add or patch (same key, same request) returns `200` with the thing as it is now. `204`: a comment removed, again on a repeat |
| `304` | `ok` | `If-None-Match` matched |
| `400` | none | Invalid name, body, parameter, header or comment `seq`; a header the endpoint does not take; a create with no `Idempotency-Key` |
| `401`, `403` | none | Token invalid, expired or revoked. Token valid but not allowed |
| `404` | `not_found` | The namespace, issue, comment or path does not exist |
| `405` | none | The path exists, under the methods in `Allow` |
| `409` | `conflict`, `archived` | Key taken by a create with a different token, or a comment add retried after its comment was removed. Namespace archived. Also `revocation_limit`, and an operator write lost to a concurrent one |
| `412` | `precondition_failed` | `If-Match` did not match the current revision |
| `413` | none | The request body is over 1 MiB, on any endpoint; it is not read past the cap |
| `422` | `key_reused` | The `Idempotency-Key` was already used here with a different request |
| `503` | none | A call did not answer within its time bound. One code, `unavailable`, and always `Retry-After: 1`: what a client does is the same whatever it was. Which part it was is `error.reason` on the wide event |

A `500` is a bug: the service is built never to answer one.

Errors use `{"error": {"code": "...", "message": "..."}}`, where `code` is the outcome value or a short fixed string.

### Issue representation

`key`, `namespace`, `title`, `body`, `state`, `labels`, `assignee`, `creator`, `comment_count`, `created_at`, `updated_at` (ISO 8601) and `revision`.

### Size limits

The gateway validates sizes before calling an entity and answers `400` when one is exceeded. Characters are Unicode code points.

| Field | Limit |
| --- | --- |
| Issue title | 256 characters |
| Issue body | 65,536 characters |
| Comment body | 65,536 characters |
| Labels | 20 per issue, 64 characters each |
| `assignee`, `creator`, comment `author` | 128 characters |
| `Idempotency-Key` | 128 characters |
| Request body | 1 MiB (`LIMITS.body_bytes`); past it `413`, before anything is parsed |

The body limits keep every row far under SQLite's per-row limit in a Durable Object (2 MB): 65,536 characters are at most 256 KiB of UTF-8. There is no cap on the number of comments per issue; a page of comments ends at 1 MiB of bodies (`LIMITS.comment_page_bytes`).

## Behavior

Every write commits in the entity first and then sends its row to one index shard. This section applies to `IssueDO` and, with namespace fields in place of issue fields, to `NamespaceDO`.

### Gateway, for every issue request

1. Verify the token and authorize against the resource path. (A read of one thing is started while the revocation record is still being read, and released once the token has passed: see Verification.)
2. Normalize the namespace and key.
3. Read the cached namespace record: it says where the namespace lives. Answer `404` if it does not exist. For writes, an archived namespace is `409 archived` (a replay of a write already made is still answered).
4. For calls that may send a row, read the cached pool record and choose one writable shard at random.
5. Call the `IssueDO` by name, in the namespace's jurisdiction.

### Create

1. If a row exists with the same `create_token` and the same request, return it with `ok`. With the same token and another request, return `key_reused`. With a different token, return `conflict`.
2. Insert the row with `revision = 1`, `created_at` and `updated_at` set to now.
3. Run index sync and wait for it, up to 500 ms in total (`awaited_create_ms`).
4. Return the issue, with `indexed` reporting whether a shard acknowledged revision 1.

### Patch

1. If the patch log holds `op` with the same request, it is a replay: return the issue as it is, changing nothing. With another request, return `key_reused`. The log keeps a key for 24 hours and at most 1,024 patches.
2. If `if_revision` is given and differs from `revision`, return `precondition_failed`.
3. Apply the changes. If nothing changed, record `op` and return. Otherwise bump `revision`, set `updated_at`, and record `op`.
4. Run index sync and wait up to 200 ms (`awaited_put_ms`). A body-only change sends its row too: the row carries `revision` and `updated_at`, which `since` and `sort=updated` read.

### Comments

Adding or removing a comment changes `comment_count` and `updated_at` and bumps `revision`, and index sync runs and is waited for up to 200 ms, as for a patch. Editing a comment body changes nothing listed and does not bump `revision`. An add is made idempotent by its key, stored with the comment: a retry returns that comment, or `conflict` if it has since been removed. An edit and a remove are idempotent as they are: an edit sets the body, and removing a `seq` below `next_comment_seq` that holds no comment answers as removed. They accept an `Idempotency-Key` like every write, check its length, and otherwise ignore it.

Waiting for the index on a write is the `index_await_put` flag, on by default ([docs/flags.md](docs/flags.md)).

### Index sync

At most one shard call is in flight per entity.

1. If nothing is in flight and `indexed_revision < revision`, build a `Row` from current state and call `put` on the home shard. With no home shard yet, take the shard the gateway chose, store it as the home first, and put there.
2. If a call is in flight, do nothing.
3. On `ok` or `stale_revision`, set `indexed_revision` to the revision sent. If `revision` has advanced, go to step 1. Once caught up, cancel the retry alarm.
4. On an error or a timeout, stay behind. The alarm armed when the put left sends it again (rule 11).
5. A caller waiting on revision `r` is released when `indexed_revision >= r` or its time limit passes.

On every request to the entity, if `indexed_revision < revision` and nothing is in flight, start index sync. With the alarm, this is the only repair mechanism, and it is inside the object.

### One home for life

An entity's home shard is chosen once, at its first put, and never changes. A shard never refuses a put, so nothing is ever moved: a full shard only leaves `writable` (no new homes are chosen there) and keeps taking puts for the rows homed in it. While a home shard is down its rows' changes wait, and the alarm sends them when it returns.

### Shard semantics

- **`put`:** if the stored row's revision is greater than or equal to the incoming one, return `stale_revision` and change nothing. Otherwise replace the row and its `label` rows in one transaction, bump `version`, and return `ok`. A put is never refused.
- **After a put** the shard reports its load (`writes_per_s`, `bytes`). At the byte cap it sets `writable = 0` and asks its pool's `PoolDO` to seal it. At 80% of the cap, or over the write budget, it asks for growth, once per pool version.
- **Every response** carries `pool_version`.

### Time

`created_at` and `updated_at` come from `Date.now()` inside the entity. They order lists. They are never used to decide which write wins. Revisions do that.

## Lists and caching

A list reads every listable shard in the pool through a cached entrypoint and merges the results. The same code lists issues in a namespace and namespaces in an account.

### Entrypoints

| Entrypoint | Cached | Role |
| --- | --- | --- |
| `Gateway` (default export) | no | Auth, validation, writes, single-entity reads |
| `ListEntry` | yes | Fan-out and merge for one canonical list request |
| `ConfigEntry` | yes | Pool records, namespace records, revocation records |

The gateway calls the cached entrypoints through `ctx.exports`, with no `Authorization` header, on a path it builds itself:

`/list?pool=…&sort=…&direction=…[&state][&labels][&assignee][&creator][&since]&per_page=…[&after]&max_age=…&jurisdiction=…&location_hint=…` (named parameters in this fixed order; unset ones are absent)

This path, query string included, is the cache key, and the order of its parameters matters (measured: [notebook/2026-12-05-platform-facts.md](notebook/2026-12-05-platform-facts.md)). Only the gateway builds it, from parameters it has validated; a client's query string never reaches a cached entrypoint.

### Fan-out

1. Read the pool record through `ConfigEntry`.
2. Call `top` on every listable shard in parallel, asking each for `ceil(2 * per_page / k) + 5` rows.
3. If any shard reports a `pool_version` newer than the record used, fetch that exact version from the config entrypoint (`/config?read=pool&pool=…&version=…`) and start again.
4. Merge by the sort key, then by ID. When an ID appears twice, keep the row with the higher revision.
5. If a shard returned its full quota and its last row sorts before the page's last row, ask that shard for more and merge again.
6. If any shard fails, fail the request. Never return a partial list.

### Cursor

Base64url of `[sort value, id]` for the last row returned. Shards continue strictly after it. The client sees it prefixed with a hash of the query's filters and order, so a cursor used with another query is `400`.

### Cache headers

| Response | `Cache-Control` | Stated bound |
| --- | --- | --- |
| List, `k <= 8` | `max-age=0, stale-if-error=60` | At most one fan-out behind: a fan-out is cut off at 3 seconds (`rpc_list_run_ms`); clients are promised 10 (`list_ms`) |
| List, `k > 8` | `max-age=3, stale-while-revalidate=3, stale-if-error=60` | At most 9 seconds behind: 3 to compute, 6 in the cache; clients are promised the same 10 |
| Pool record, current | `max-age=3600, stale-while-revalidate=86400, stale-if-error=604800` | Corrected by version echo |
| Pool record, by version | `max-age=31536000, immutable` | Never changes |
| Namespace record | `max-age=2, stale-while-revalidate=3, stale-if-error=3600` | About 30 seconds with the 25-second isolate copy; up to 2 hours while the record cannot be read |
| Namespace record, not found | `max-age=5` | About 10 seconds with the 5-second isolate memo |
| Revocation record | `max-age=2, stale-while-revalidate=3, stale-if-error=3600` | About 30 seconds with the 25-second isolate copy; up to 2 hours while the record cannot be read |

- Use `max-age`, never `s-maxage`, `must-revalidate` or `proxy-revalidate`.
- A list's `ETag` is a hash of every shard's `version` plus the pool version. On a conditional request, `ListEntry` calls `summary` on each shard and returns `304` when the hash matches.
- List responses carry `Cache-Tag` of the pool name. Config responses carry a tag of their own key.

### List freshness

A client is given one figure: a write is in every list sent 10 seconds or more after the write's response (`list_ms`). It follows from the list cache policy, for a write whose row its shard has:

- Pools of 8 shards or fewer: `max-age=0, stale-if-error=60`. No list is answered from a stored copy. A request that arrives while the same path is being computed shares that answer (measured: REVALIDATED), and `ListEntry` is cut off at `rpc_list_run_ms` (3 seconds). So a write is in every list sent 3 seconds or more after its response.
- Wider pools: `max-age=3, stale-while-revalidate=3, stale-if-error=60`. 3 seconds to compute plus 6 in the cache: 9 seconds.
- A write whose row its shard did not take is sent again by the issue itself, after about 2 seconds and then at doubling intervals for an hour, and by any request to the issue. It is listed with the `updated_at` of the write, not of its arrival, so a client that follows changes with `since` starts each sync before the last `updated_at` it saw, not at it (README "Lists"; `test/faults/faults.test.ts`).
- A namespace whose state cannot be read: `max-age=60, stale-while-revalidate=60, stale-if-error=60`.
- `stale-if-error` counts from the end of `max-age`: while `ListEntry` fails, the last good page is served for 60 seconds more. The outer bound in any combination is 3 + 60 + 60 = 123 seconds, promised as 130.

### Guarantees to test

- A single-entity read returns the latest committed revision.
- A list sent 10 seconds or more after an awaited write returned with `indexed` true includes that revision, whatever the size of the pool.
- A list on a pool of 8 or fewer shards never returns data older than the fan-out before the most recent one.
- No list returns a row for an entity that does not exist.

## Control plane

`AccountDO` holds the revocation record of one account, and `PoolDO` the record of one pool. Request paths read them only through `ConfigEntry`, and they keep working on cached or default data when it is down.

### Static stability

- A pool with no record is version 0 with shards 0 and 1. Callers construct this default locally when a fetch fails and nothing is cached.
- A stale pool record is always safe for writers. Every shard accepts every put, so the worst a writer with an old record does is home a new issue on a shard that has since been sealed, which still lists it.
- A stale pool record is made safe for listers by the version echo in the fan-out steps.
- When `AccountDO` or `PoolDO` is unavailable, creates, edits, reads and lists continue. Growth and sealing bookkeeping pause.

### Placement

For each call that may send a row, the gateway picks one writable shard at random from the pool record it holds.

- No load data is kept or compared: every isolate would hold the same stale view and pick the same shard. Load is handled by the pool instead: a shard over its write budget or near its byte cap asks for growth, and a full one is sealed.
- The shard is passed to the entity as `shards`. The entity uses it only when it has no home shard yet.

### Limits

| Limit | Value | Effect |
| --- | --- | --- |
| Write budget | 300 writes/s over 30 s | Above it, the shard requests growth. It still accepts every put |
| Byte cap | 2 GiB of database | At the cap, the shard leaves `writable` and asks to be sealed. It still accepts puts for its rows |
| Growth threshold | 80% of the byte cap | The shard requests growth before it seals |
| Cache switch | `k > 8` | List responses move from `max-age=0` to `max-age=3` |
| Awaited put | 200 ms (500 ms on a create) | Time a write waits for its row to be acknowledged |

All five are constants in `core/pool.ts`.

Every RPC also has a time bound there (`rpc_*`), set near the call's measured p99.9 to maximum, with a named fallback for when it is hit: a second send, a stale copy, the retry alarm, or a `503` with `Retry-After`. A call to an issue or namespace object that fails with an error the platform marks retryable is sent once more, on a new stub, inside the same bound; an overloaded object is never sent to again. A bound a caller waits on is longer than the bounds of the calls made inside it. The table of sites, measurements, bounds and fallbacks, and the worst-case time of each kind of request (3.5 s for a read, 4.5 s for a write, 6 s for a list), is in [docs/internals.md](docs/internals.md#rpc-bounds).

### Growth

A pool doubles. `grow({ seen_version })` on the pool's `PoolDO` is ignored when the stored version is already greater than `seen_version`.

1. Write version `v + 1`: the new shard names are added to `listable`. Store `growth: announcing` with the shards whose ack is still needed.
2. Call `setPool({pool_version: v + 1, writable: true})` on every existing writable shard, `setPool({pool_version: v + 1, writable: false})` on sealed ones, and the same with `writable: false` on each new shard. Remove each from `pending` as it answers.
3. When `pending` is empty, write version `v + 2`: the new shards are added to `writable`, and `growth` becomes `opening`.
4. Call `setPool({pool_version: v + 2, writable: true})` on each new shard. When all have answered, `growth` is `stable` again.
5. Purge the pool record's cache tag, best effort.

Every call to `grow` or `getPool` first resumes an unfinished growth. That is what drives growth to completion without an alarm.

### Sealing

A shard at its byte cap sets `writable = 0` and calls `seal({ shard })` on its `PoolDO`. The record is rewritten with that shard removed from `writable`, as a single version bump. If fewer than two writable shards remain, `seal` continues into growth.

### Not built now

Shrinking a pool, compaction, and cold storage. Rule 12 fixes how they will work: sealed rows move to write-once objects, and tombstones stay in the old shard.

## Touch ledger

This table is the contract. An operation may make Durable Object calls only as listed, and tests assert it. `k` is the size of the pool being listed.

| Operation | IssueDO | NamespaceDO | Index shards | AccountDO |
| --- | --- | --- | --- | --- |
| Verify a token, warm | 0 | 0 | 0 | 0 |
| Mint a token | 0 | 0 | 0 | 1 (`recordMint`) |
| Read a token's own claims | 0 | 0 | 0 | 0 |
| List the account's tokens | 0 | 0 | 0 | 1 (`listTokens`) |
| Revoke a token | 0 | 0 | 0 | 1 |
| Create an issue | 1 | 0 | at most 1 `put` | 0 |
| Read an issue or its comments | 1 | 0 | 0 | 0 |
| Patch an issue (any field, the body included) | 1 | 0 | at most 1 `put` | 0 |
| Add or remove a comment | 1 | 0 | at most 1 `put` | 0 |
| Edit a comment | 1 | 0 | 0 | 0 |
| List issues, cache hit | 0 | 0 | 0 | 0 |
| List issues, fan-out | 0 | 0 | `k` reads, plus refills | 0 |
| Create a namespace | 0 | 1 | 1 `put` | 0 |
| Read a namespace | 0 | 1 | 0 | 0 |
| Read one issue, its comments or a namespace with a revoked token, on an isolate that had to wait for the revocation record (`read.discarded`) | 1, or 0 | 0, or 1 for a namespace | 0 | 0 |
| Archive a namespace | 0 | 1 | 1 `put` | 0 |
| List namespaces, fan-out | 0 | 0 | `k` reads | 0 |
| Audit one page of one shard | 1 `audit` per row, at most 100 | 0 | 1 `summary` and 1 `top` | 0 |
| Export one page | 1 `get` per issue, 1 `listComments` per 100 comments | 1 `get` per namespace | 1 `top` per shard segment, and 1 `summary` each time a pool is finished | 0 |
| Config read, cache miss | 0 | 0 or 1 | 0 | 0 or 1 |
| Flag overrides read, cache miss | 0 | 0 | 0 | 1 |
| Flag ruleset read, cache miss | 0 | 0 | 0 | 0, and 3 `FlagReplicaDO` reads plus at most 3 repair stores |
| Create an account (operator) | 0 | 0 | 0 | 1 |
| One step of an import (operator) | at most 1 | 1 | at most 1 `put` | 0 |
| Pool growth | 0 | 0 | `2k` `setPool` calls | 0, and 2 writes to the `PoolDO` |
| Read the global flags (operator) | 0 | 0 | 0 | 0, and 3 `FlagReplicaDO` reads |
| Replace the global flags (operator) | 0 | 0 | 0 | 0, and 6 `FlagReplicaDO` reads plus 3 stores |
| Read, replace or clear the fault rules (operator) | 0 | 0 | 0 | 0, and the `FlagReplicaDO` calls of the global flags: the rules are part of that record |
| Read or replace an account's flag overrides (operator) | 0 | 0 | 0 | 1 |

### Cached reads are not touches

Reads through `ConfigEntry` that are served from cache count as zero. A miss is one call to `NamespaceDO`, `AccountDO` or `PoolDO`, bounded by the cache lifetime per key per data center.

Every authenticated request also reads two feature-flag records ([docs/flags.md](docs/flags.md)): the global ruleset and its account's overrides. Both are config reads through the cache, exactly like revocations: an isolate decides by its copy for up to `LIMITS.trust_ms` (25 s) and refreshes it behind the answer once it is 1 s old, the cache behind it for `CACHE_FLAGS` and `CACHE_OVERRIDES`, and only a miss reaches an object: a flag change is in force everywhere within about 30 seconds (25 + 2 + 3), as a revocation is. A miss on the overrides is one call to `AccountDO`; a miss on the ruleset is three calls at once, one to each `FlagReplicaDO` (`flags-0`, `flags-1`, `flags-2`). A flag replica reports itself as class `config` in `touched`, so `touch.config` counts it when it is called directly, which only the operator's flag endpoints do. No request path calls a flag replica or reads overrides directly, and no Durable Object evaluates a flag: the gateway decides once per request and passes plain decisions down. In vitest (no Workers Cache) these reads show as `via: "cache_miss"`, as revocations do.

The global ruleset also carries the fault rules of [docs/chaos.md](docs/chaos.md): which calls to break on purpose, for whose requests, until when. A request is armed with the rules that apply to it from the copy its isolate already holds (no read is added), every call it makes asks what is armed before it is sent, and what is armed travels to the issue's object in the RPC argument. Rules are written by an operator through `GET`, `PUT` and `DELETE /v1/faults` (the last is the kill switch), every rule has an end time at most an hour ahead, and a deploy with `FAULT_INJECTION=off` injects nothing.

### Rate bounds

- **`IssueDO`:** the operation rate on that one issue.
- **Shard writes:** new rows at `creates / k`, plus edits and comment bumps for the rows homed there. Bounded by the write budget and the byte cap: past either, the pool grows.
- **Shard reads:** `k` per fan-out, with at most one fan-out in flight per cache key per data center.
- **`AccountDO`:** one read per cache lifetime per key per data center. Its keys are the revocation record and the flag overrides.
- **`PoolDO`:** one read per cache lifetime per data center, and `2 * log2(k)` writes over a pool's life.
- **`FlagReplicaDO`:** each of the three is read once per cache lifetime of the ruleset per data center, whatever the request rate, and written only by an operator's change or a read repair.

### Enforcement

Every RPC method returns `touched`. The gateway and `ListEntry` concatenate what they receive. In test builds the full list is returned in an `X-Touched` header. `test/ledger` asserts each row of this table, including after random sequences of operations.

## Telemetry

Use Workers Observability only. Tracing is automatic for RPC calls into Durable Objects, so a trace already shows which objects an operation touched. The work here is a small fixed vocabulary of attributes, one wide event per unit of work, and a set of queries that must stay empty or under a bound.

### One wide event per unit of work

A unit of work is one invocation: a gateway request, a run of a cached entrypoint, an object's method call or alarm. Each writes exactly one wide event, a log line that begins with every attribute set on its span while it ran and then states its own. [docs/internals.md](docs/internals.md), "Cost", lists every field with an example of each and says what is not captured.

| Event (`span`) | Written | Carries |
|---|---|---|
| `gateway` | when the response is returned (for a read whose answer was discarded, `read.discarded`: when that read has ended, behind the response) | identity (`op`, `account_id`, `account`, `namespace`, `token.id`), `outcome`, `status`, `build`, `answer_ms` and where it went (`authentication_ms`, `config_reads_ms`, `entity_ms`, `list_ms`, and the sums by site), `touch.*`, and the request's cost as its objects reported it back: `cost.do_requests`, `cost.statements`, `cost.rows_read`, `cost.rows_written`, `cost.alarms_set`, and `cost.<class>.requests`, `.rows_read`, `.rows_written` for each class reached |
| `object` | when the invocation is over, the work behind its reply included | `object` (the class), `method` (or `alarm`), `outcome`, `build`, `jurisdiction`, `account_id`, `namespace_id` and `namespace` for an entity that exists, `ran_ms`, `downstream.count` and `downstream_ms` (calls it made), `background_ms`, and everything it used: `cost.statements`, `cost.rows_read`, `cost.rows_written`, `cost.alarms_set`, `cost.alarms_deleted`, `cost.active_ms` (wall time it kept the object active: the proxy for billed duration) |
| `entry` | when `ListEntry` or `ConfigEntry` has run (a cache miss) | `entrypoint`, `read`, `outcome`, `status`, `build`, `took_ms`, `downstream.count`, `downstream_ms`, a list's statistics, and `cost.*` as on the gateway's event |

Rules for cost:

- **One counted port.** Every Durable Object class runs every SQL statement through `metered` (`src/do/sql.ts`). It runs the statement to its end before reading the cursor's `rowsRead` and `rowsWritten`, because the final value is the one billed. One statement per `exec`. No object uses the key-value API. `setAlarm` and `deleteAlarm` are called only through `src/do/invocation.ts`, which counts them.
- **Every public method and alarm of every class runs inside `invoked`** (`src/do/invocation.ts`): that is what counts it and writes its event.
- **Cost travels back on `touched`.** The first entry of a reply's `touched` is the object that replied, and carries its `cost` as of the reply. An object that calls another passes that entry's cost on. A library-based object reports through the library's facts (`rows_read`, `rows_written`).
- **Additive across version skew.** An entry with no `cost`, or a cost or facts with a field missing, is read as one request that used nothing: read costs only through `costIn` (`src/core/cost.ts`).
- **What happens after the reply does not travel back.** It is on the object's own event, and totals for reconciling with the bill come from `object` events, not from `gateway` events.

### Setup

- Set `observability.traces.enabled` to `true` in the Wrangler config, with full sampling until traffic makes that impractical.
- Read [Workers tracing](https://developers.cloudflare.com/workers/observability/traces/) and [Custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/) before writing `telemetry.ts`.
- Durable Object spans carry `cloudflare.durable_object.id`, per the [instance ID changelog](https://developers.cloudflare.com/changelog/post/2026-07-24-durable-object-instance-observability/).

### Attributes on the gateway's root span

| Attribute | Values |
| --- | --- |
| `op` | `issue.create`, `issue.get`, `issue.patch`, `comment.add`, `comment.edit`, `comment.remove`, `comment.list`, `issue.list`, `namespace.create`, `namespace.get`, `namespace.patch`, `namespace.list`, `namespace.audit`, `account.export`, `token.mint`, `token.revoke`, `flags.get`, `flags.put`, `overrides.get`, `overrides.put`, `faults.get`, `faults.put`, `faults.kill`, and `none` for a request that matched no route |
| `account_id`, `account`, `namespace` | Account ID, what the account is called, and normalized namespace |
| `request_id` | The `X-Request-Id` the client was given |
| `error.reason` | Which part did not answer, on a `503` |
| `outcome` | The `Outcome` value, or the HTTP status for errors with none |
| `touch.issue`, `touch.namespace`, `touch.shard`, `touch.config` | Counts from the merged `touched` list |
| `indexed` | `true` or `false` on writes |
| `index_lag_ms` | Time from commit to shard ack, on awaited writes |
| `pool.k`, `pool.version` | From the pool record used |
| `cache.status` | `Cf-Cache-Status` of the cached entrypoint's response, on lists |
| `token.id` | Token ID. Never log the token |
| `read.ahead` | `true` when the request's read was started before the revocation record had answered (the isolate held no copy to decide by). Absent otherwise |
| `read.discarded` | `true` when such a read's answer was thrown away because the token did not pass (`401 token_revoked`, `503 unavailable`). `touch.*` and `cost.*` on that event still count the read: it did reach an object |
| `flags.version`, `flags.source`, `flags.reason` | The global flag ruleset this request was decided with: its version (0: none), where it came from (`fresh`, `cache`, `stale`, `defaults`) and, for `defaults`, why (`never_written`, `timeout`, `error`, `undecodable`) |
| `overrides.source`, `overrides.reason` | The same for the account's flag overrides |
| `flag.hedge_entity_reads`, `flag.index_await_put` | What each flag was decided to be, on the requests that act on it |

### Attributes elsewhere

- **`ListEntry` root span:** `pool.k`, `shards.read`, `rows.fetched`, `rows.returned`, `refills`, `pool.refetched` (also on its `entry` event).
- **Each Durable Object method:** `method`, `outcome`, and for entities `revision` and `indexed_revision`.
- **Each `put` and `remove`:** `id` and `revision`, so shard spans can be matched to an entity when they are not in the same trace.
- **Every RPC is one `rpc.call` line of its own**, written by the caller and keyed by `call_id`, so several calls to one site in one request never overwrite each other. Every call has `site`, `object` and `kind` (empty for a call that is not yet on the RPC library, except a config read's kind), `outcome`, `took_ms`, `bound_ms`, `caller_build` and `server_build`. A call made through the library ([docs/rpc.md](docs/rpc.md)) adds: `ended` (which limit ended it), `attempts`, `answered_by`, `hedged`, `backoff_ms`, each attempt's `attempt.N.outcome` and `attempt.N.ms`, `skew` (the builds differ), the object's own facts `ran_ms`, `woke` (it loaded its state from storage for this call), `sql_statements`, `rows_read`, `rows_written`, `replayed`, and `transit_ms` (the answering attempt less `ran_ms`). A call that was not answered is also one `rpc.unanswered` line; a call that is not on the library and was sent again is one `rpc.hedged` line (it was late) or one `rpc.retried` line (a send failed with a retryable error), each with `attempts`, `answered_by`, `backoff_ms` and each send's `attempt.N.outcome` and `attempt.N.ms`; each of its sends is its own `rpc.call` line with its `attempt`. Every `rpc.call` line has `fault.injected`; a call a fault rule injected into also has `fault.rule`, and the unit of work that made it has `fault.count` and `fault.rules` on its wide event. A gateway request a rule was armed for has `fault.armed`. `node bin/q.ts` leaves armed requests of `internal-*` accounts out of the SLI and counts them apart; armed requests of any other account (a widened rule) stay in it ([docs/chaos.md](docs/chaos.md)).
- **Every RPC is also summed on the span it was made from,** by site: `rpc.<site>.count`, `rpc.<site>.total_ms`, `rpc.<site>.max_ms`. The sums are per unit of work (a gateway request, a run of `ListEntry` or `ConfigEntry`, an object's invocation), include what runs behind the answer, and are on the unit's wide event.
- **Each call served by a library-based object** is one `rpc.served` line, and the same fields on the object's span under `rpc.`: `call_id`, `attempt`, `object`, `kind`, `outcome` (`answered`, `unsupported` with a `reason`), both builds and `skew`, `ran_ms`, `woke`, `sql_statements`, `rows_read`, `rows_written`, `replayed`, `rerun` (the same attempt arrived twice: a retry by the runtime).
- **The gateway's line and span carry `answer_ms`:** the time until the response was returned. The span's own duration also covers `waitUntil` work, so it is not what the client waited.
- **An issue or namespace object that had to load its state from SQL** (a wake) marks its span `entity.woke` and writes one `entity.wake` line (`cls`, `outcome`: `live` or `absent`).
- **Reads through the cache are summed by kind,** like calls: `read.cache.<kind>.count`, `.total_ms`, `.max_ms` on the caller's span (kinds `namespace`, `revocations`, `flags`, `overrides`, `pool`, `list`) and `read.origin.<kind>.*` on the entrypoint's. Each is also one `read` line.
- **No telemetry carries a token, a body, a title, an operation id or any free text.** Errors are named by their class.

### Transition log

Each Durable Object shell logs one structured line per transition: object class, message type, outcome, and the effects returned by the core function. No bodies and no tokens.

### Invariant queries

Save these in the Query Builder. The first five must return zero rows.

| Claim | Query |
| --- | --- |
| Reads touch no shard | `op` in (`issue.get`, `namespace.get`) and `touch.shard > 0` |
| No issue path touches config or namespace objects | `op` starts with `issue.` or `comment.` and (`touch.config > 0` or `touch.namespace > 0`) |
| A write touches one entity | `op` is a write and `touch.issue + touch.namespace != 1` |
| A write touches at most one shard | `op` in (`issue.create`, `issue.patch`, `comment.add`, `comment.remove`) and `touch.shard > 1` |
| Token paths touch nothing | `op = token.mint` and any `touch.*` above 0 |
| Shard write bound | `put` spans per second grouped by `cloudflare.durable_object.id`. Maximum under the write budget |
| Collapsing | `ListEntry` invocations divided by gateway spans with `op = issue.list` |
| Visibility | `index_lag_ms` at p99 and maximum, and the count of `indexed = false` |
| Pagination cost | `rows.fetched / rows.returned` |
| Cost by operation and by object method | `node bin/cost.ts`: rows read, rows written, billed requests and active time, with an estimate per million at list prices |

### Canary and audit

- **Canary:** a cron-triggered Worker that, every 5 minutes (each minute until 2026-12-07), in a dedicated namespace, ensures its one long-lived issue (a create with a fixed `Idempotency-Key`: 201 once, a 200 replay after), reopens it, lists until the list has it (at most 10 seconds), patches, lists again the same way, comments, and asserts each stated guarantee. It records pass or fail as a span attribute.
- **Audit:** `GET /v1/accounts/{account_id}/namespaces/{namespace}/audit`, an operator's, with `shard`, `limit` (1 to 100) and `after`. It reads one page of one shard of the namespace's issue pool and asks each row's entity whether the row is its own, at its revision. An operator walks a pool page by page. Its answer names internal objects and may change without notice.

## Code layout and conventions

All decision logic lives in pure functions under `src/core`. Durable Object classes and entrypoints are thin shells that load state, call a core function, apply the effects it returns, and reply.

```
src/
  core/                 no Cloudflare imports, no I/O, no clock, no randomness
    types.ts            Outcome, Row, Touched, PoolRecord, messages, effects
    option.ts           Option and its helpers, in place of null and undefined
    decode.ts           the only place untyped input becomes typed data
    cost.ts             what a call to an object cost, and how it is read back across version skew
    names.ts            IDs, names, and the Durable Object names made of them
    token.ts            parse, verify, authorize, mint
    entity.ts           transitions for IssueDO and NamespaceDO, index sync, the retry alarm
    shard.ts            transitions for IndexShard over an abstract row store
    pool.ts             limits, default record, placement, growth and seal steps
    flags.ts            feature flags: registry, records, evaluation, the replicas' agreement on a write and their protocol (docs/flags.md)
    faults.ts           fault rules: the rule, what may be written, and which fault a call gets (docs/chaos.md)
    merge.ts            top-k merge, dedupe, cursor, fetch size, ETag
    query.ts            list queries: order, filters, cursor
    slo.ts              the objective, burn rate, and the rules that say the budget is in danger
    export.ts           the export walk as a state machine (docs/export.md)
  do/
    issue.ts  namespace.ts  shard.ts  account.ts  pool.ts  flag-replica.ts
    entity.ts           what IssueDO and NamespaceDO share: the outbox, the retry alarm, replays, audit
    sql.ts              the one counted SQL port every class uses, and decoded reads
    migrations.ts       the steps that change a stored shape in place (docs/migrations.md)
    invocation.ts       one object invocation as a unit of work: counted, cost on the reply, one wide event
  entry/
    gateway.ts  route.ts  check.ts  auth.ts  http.ts  list.ts  config.ts  export.ts  flags.ts  canary.ts
  rpc/                  the RPC library: protocol, policy, client, server (docs/rpc.md). Nothing in it knows this service
  rpc.ts                bounds, the door, addressing, the library wired to this service, and fault rules applied to every call
  settings.ts           cache policies an operator may change at deploy time
  telemetry.ts
test/
  core/                 unit tests for every core module
  checker/              interleaving checker and its invariants
  ledger/               touch-set tests
  api/                  end-to-end tests against the HTTP API
  faults/               each fault, its degraded answer, and recovery
  fuzz/                 random requests against the API's contract
cloudflare.config.ts
```

### Conventions

- **TypeScript, strict mode.** No classes in `core`. Use plain data and functions.
- **Transitions:** `step(state, message, env) -> { state, effects, reply }`, where `env` supplies `now` and random values. Core code never calls `Date.now()` or `Math.random()`.
- **Effects are data:** `call_shard`, `store`, `reply`, `log`. Shells execute them. The checker interprets them.
- **Storage:** SQLite through `ctx.storage.sql`. An entity's table is created by its first successful create and every other table by the first write that needs it (making a table is billed as rows written), never in the constructor and never on a read. Every class is SQLite-backed (`storage: "sqlite"`).
- **Stored data survives every deploy.** A stored shape changes only by a migration step, applied in place by each object when it wakes; no object's name ever changes. `bin/schema.ts` fails a deploy that breaks either ([docs/migrations.md](docs/migrations.md)).
- **RPC only** between Workers and Durable Objects. No `fetch` to a Durable Object.
- **Every method returns `outcome` and `touched`.** No free-text errors across a boundary.
- No alarm other than the entity's index retry (rule 11), no `setTimeout` used for correctness.
- **Tests:** Vitest with `@cloudflare/vitest-pool-workers` for `ledger` and `api`. Plain Vitest for `core` and `checker`.

### Worker configuration

The configuration is `cloudflare.config.ts`, deployed with `cf deploy` (never Wrangler).

- Durable Object classes `IssueDO`, `NamespaceDO`, `IndexShard`, `PoolDO`, `AccountDO` and `FlagReplicaDO` in the `exports` map, reached through `ctx.exports`, not through bindings.
- Observability with traces enabled and full sampling.
- Caching disabled on the default entrypoint and enabled on `ListEntry` and `ConfigEntry` through the `exports` map.
- Secrets: `TOKEN_KEY_{kid}` and `MAGIC_TOKEN_HASHES`.
- Two Pipelines streams, `EVENTS` and `READS`: the per-write event record and one row per read through a cache.
- A cron trigger, every 5 minutes (approved 2026-12-07; each minute before), for `canary.ts`.

Confirm the exact configuration keys against the [Workers Cache configuration docs](https://developers.cloudflare.com/workers/cache/configuration/) before changing them. Do not guess them.

## Build phases

Build in this order. A phase is done when every check under it passes.

### Phase 1: functional core and checker

Write `src/core` and `test/core`, then `test/checker`. No Durable Object code yet.

The checker explores every ordering of message delivery, acknowledgment, timeout and crash for a bounded world: two issues, one namespace, a pool growing from two shards to four, one crash, one retry.

- [ ] `core` has no imports from `cloudflare:*` and no use of `Date` or `Math.random`.
- [ ] Unit tests cover every outcome of every transition.
- [ ] Checker invariant, existence: every shard row belongs to an existing entity.
- [ ] Checker invariant, uniqueness: one live entity per name. Same key and token is idempotent. A different token conflicts.
- [ ] Checker invariant, revisions: a shard row's revision never decreases and never exceeds its entity's.
- [ ] Checker invariant, awaited writes: after a write returns `indexed` true, any fan-out begun later includes that revision.
- [ ] Checker invariant, growth: no completed list omits a shard that held an acknowledged row when it began.
- [ ] Checker invariant, repairability: an entity missing from every shard has `indexed_revision < revision`.
- [ ] Checker invariant, single home: an entity's row is in exactly one shard, its home, once it is indexed.
- [ ] Checker invariant, paging: a walk in created order returns no ID twice.
- [ ] Deliberately breaking each rule in the core makes at least one invariant fail.

### Phase 2: issues on a fixed pool

Write `do/issue.ts`, `do/shard.ts`, `entry/gateway.ts`, `entry/list.ts`. Use the default pool record everywhere and a test-only static token.

- [ ] Every issue and comment endpoint passes `test/api`.
- [ ] `test/ledger` passes for every issue row of the touch ledger.
- [ ] A create with both shards made to fail returns success, not indexed, and the next request to that issue repairs it.
- [ ] Cursor paging over 1,000 issues returns each exactly once, in both sort orders with no concurrent writes.
- [ ] List responses carry the specified `Cache-Control`, `ETag` and `Cache-Tag`, and a matching `If-None-Match` returns `304`.

### Phase 3: tokens and namespaces

Write the token paths in the gateway, `do/namespace.ts` and `entry/config.ts`.

- [ ] Token tests: bad MAC, unknown `kid`, expired, wrong account, each scope level, each action.
- [ ] A token cannot mint a wider scope, more actions, or a later expiry than its own.
- [ ] A magic token can mint for any account. Its hash comparison is constant time.
- [ ] Issue writes in a missing namespace return `404`, and in an archived one `409`.
- [ ] `test/ledger` shows zero `NamespaceDO` and zero `AccountDO` calls on issue requests with a warm cache.

### Phase 4: control plane

Write `do/account.ts`, placement, growth and sealing. Add revocation.

- [ ] A shard driven over its write budget triggers growth, and the pool reaches version `v + 2` with four writable shards.
- [ ] Lists issued continuously during growth never miss an acknowledged row.
- [ ] With `AccountDO` made unavailable, creates, edits, reads and lists still pass on cached and default records.
- [ ] A shard at its byte cap seals, and new issues land elsewhere.
- [ ] An edit whose home shard fails is answered, not indexed, and the retry alarm lists it once the shard returns.
- [ ] A revoked token is rejected within 30 seconds. With the revocation record unreachable and nothing cached, requests return `503`.

### Phase 5: verification in production

Write `telemetry.ts`, the saved queries, `entry/canary.ts` and the audit call.

- [ ] Every attribute in the Telemetry section appears on the right span.
- [ ] The five zero-row queries return nothing after a full run of `test/api` against a deployed Worker.
- [ ] The canary runs every 5 minutes and fails visibly when a guarantee is broken on purpose.
- [ ] The audit call reports no mismatches on a namespace with 10,000 issues.

### Experiments to run once deployed

These check platform behavior the design assumes. Report the results. Do not change the design on your own if one fails.

- [ ] Concurrent requests for a stale `max-age=0` entry cause one `ListEntry` invocation per data center.
- [ ] `stale-if-error` is honored on a `max-age=0` response.
- [ ] The path built by the gateway is the whole cache key for a cached entrypoint.
- [ ] A purge issued inside `ListEntry` or `ConfigEntry` clears that entrypoint's cache.
- [ ] The highest sustained `put` rate one shard handles with p99 under 50 ms.

## Defaults chosen and open items

### Decided

- **Close only.** Issues and namespaces are never deleted.
- **A create with no reachable shard succeeds.** It is listed once a shard takes its row.
- **Namespaces are objects** with their own `NamespaceDO` and an account-level pool for listing them.
- **Customer-supplied names are the primary identity**, with a UUID as the fallback, both through `idFromName`.
- **Pool config is account-level**, read through a long-lived cache with built-in defaults.

### Defaults that need a decision

- [ ] **Revocation failure policy:** serve on a cached record up to 1 hour old, then `503`. With nothing cached, `503`.
- [ ] **Token lifetime:** 90 days at most.
- [ ] **Tokens are not recorded.** They cannot be listed, only revoked by `token_id` or by issue time.
- [ ] **Namespace archive lag:** issue writes may be accepted for about 30 seconds after archiving.
- [ ] **Comments are nested** under their issue in the URL, which differs from GitHub's flat comment path.
- [ ] **The five limits** in the Control plane section are placeholders until the shard write budget is measured.

### Known gaps

- An entity whose row was not acknowledged within the retry alarm's horizon (an hour) and which is never requested again stays unlisted. Closing this needs an external record of creates and a sweep.
- `sort=updated` can skip or repeat rows during a walk. `since` with ascending order is the complete alternative.
- Order by creation time across entities depends on clock agreement between Durable Objects.
- Trace-based invariant queries are statistical once sampling drops below 100%.

### Sources

- [Workers Cache overview](https://developers.cloudflare.com/workers/cache/), [configuration](https://developers.cloudflare.com/workers/cache/configuration/) and [purge](https://developers.cloudflare.com/workers/cache/purge/).
- [Workers tracing](https://developers.cloudflare.com/workers/observability/traces/), [custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/), and the changelog entries for [tracing across Durable Object calls](https://developers.cloudflare.com/changelog/post/2026-05-07-automatic-tracing-across-do-and-worker-subrequests/) and [RPC spans](https://developers.cloudflare.com/changelog/post/2026-09-17-javascript-rpc-session-spans/).

These pages were read through summaries or search excerpts. Read them in full before relying on a specific header, option or attribute name.
