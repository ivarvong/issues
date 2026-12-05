# Issues

An issue tracker you talk to over HTTPS and JSON. It runs on Cloudflare Workers and Durable Objects, and it is built for programs and agents: every write is safe to retry, every refusal says exactly what was wrong, and a single issue is always read current.

```
https://issues.ivar.workers.dev
```

```sh
B=https://issues.ivar.workers.dev
H="Authorization: Bearer $ISSUES_TOKEN"

curl -X PUT   "$B/v1/namespaces/backend" -H "$H" -H "Idempotency-Key: ns-backend"
curl -X PUT   "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H "Idempotency-Key: $(uuidgen)" \
     -H "Content-Type: application/json" -d '{"title":"Fix login","labels":["bug"]}'
curl          "$B/v1/namespaces/backend/issues/fix-login" -H "$H"
curl -X PATCH "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H 'If-Match: "1"' \
     -H "Idempotency-Key: $(uuidgen)" -H "Content-Type: application/json" -d '{"state":"closed"}'
curl          "$B/v1/namespaces/backend/issues?state=all" -H "$H"
```

Every request and response in this document was captured from production on 2026-12-05 by [`bin/examples.ts`](bin/examples.ts), which you can run yourself.

**Contents:** [What you can rely on](#what-you-can-rely-on) · [Authentication](#authentication) · [Endpoints](#endpoints) · [Issues](#issues) · [Comments](#comments) · [Lists](#lists) · [Namespaces](#namespaces) · [Tokens](#tokens) · [Errors](#errors) · [Limits](#limits) · [Reliability](#reliability) · [Performance](#performance) · [For agents](#for-agents) · [Known limits](#known-limits) · [How it works](#how-it-works) · [Developing](#developing)

## What you can rely on

1. **You choose the key, and the key is the identity.** `PUT .../issues/{key}` creates the issue with that key. There are no sequence numbers. Without a natural key, `POST .../issues` generates a UUID.
2. **Every write is safe to retry.** Send an `Idempotency-Key` header and re-send it on a retry: the write happens once. See [Retrying](#retrying).
3. **One issue is always read current.** A `GET` of an issue returns the latest committed revision. Lists are derived and can trail a write for a moment; you can ask for a list that includes your own write. See [Seeing your own write](#seeing-your-own-write).
4. **Nothing is silently ignored.** An unknown field, an unknown query parameter or an invalid value is a `400` that names it. Nothing you send is dropped without telling you.
5. **Nothing is deleted.** Issues are closed and namespaces are archived. Only comments can be removed.
6. **Overload slows lists, never writes.** A write commits in the issue itself. If the list index is slow, the write still succeeds and tells you it is not listed yet.

Names (namespaces and issue keys) use `A-Z a-z 0-9 . _ -` only, and are case-insensitive: `Fix-Login` and `fix-login` are the same issue, displayed as first written.

## Authentication

```
Authorization: Bearer <token>
```

That header is the only place a credential is accepted. Tokens are secrets: keep them out of URLs and logs.

| You sent | You get |
|---|---|
| No header | `401`, `WWW-Authenticate: Bearer realm="issues"` |
| A token that is not accepted | `401`, `WWW-Authenticate: Bearer realm="issues", error="invalid_token"` |
| A valid token that does not cover the request | `403`, `WWW-Authenticate: Bearer realm="issues", error="insufficient_scope"` |

To get your first token, see [Tokens](#tokens).

## Endpoints

| Method and path | Action needed | Does |
|---|---|---|
| `PUT /v1/namespaces/{ns}` | `admin` | Create a namespace. No body |
| `GET /v1/namespaces/{ns}` | `read` | Read a namespace |
| `PATCH /v1/namespaces/{ns}` | `admin` | Archive, un-archive, set list freshness |
| `GET /v1/namespaces` | `read` on scope `*` | List namespaces |
| `PUT /v1/namespaces/{ns}/issues/{key}` | `write` | Create an issue under your key |
| `POST /v1/namespaces/{ns}/issues` | `write` | Create an issue under a generated UUID |
| `GET /v1/namespaces/{ns}/issues/{key}` | `read` | Read an issue |
| `PATCH /v1/namespaces/{ns}/issues/{key}` | `write` | Change an issue |
| `GET /v1/namespaces/{ns}/issues` | `read` | List issues |
| `POST .../issues/{key}/comments` | `write` | Add a comment |
| `GET .../issues/{key}/comments` | `read` | List comments |
| `PATCH .../issues/{key}/comments/{seq}` | `write` | Edit a comment |
| `DELETE .../issues/{key}/comments/{seq}` | `write` | Remove a comment |
| `POST /v1/tokens` | `mint` | Mint a narrower token |
| `POST /v1/tokens/revoke` | `admin` on scope `*` | Revoke tokens |

Bodies are JSON. Timestamps are ISO 8601 UTC. A known path with the wrong method answers `405` with an `Allow` header. A path that does not exist (including one with a trailing slash) is `404`.

## Issues

### Create

```
PUT /v1/namespaces/Docs/issues/Fix-Login
Idempotency-Key: k1
{"title":"Fix login","body":"It is broken.","labels":["bug","p1"],"assignee":"sam"}

201
ETag: "1"
X-Indexed: true
X-Read-Token: <32 hex>
{"key":"Fix-Login","namespace":"docs","title":"Fix login","body":"It is broken.","state":"open",
 "labels":["bug","p1"],"assignee":"sam","creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","comment_count":0,
 "created_at":"2026-12-05T19:07:36.770Z","updated_at":"2026-12-05T19:07:36.770Z","revision":1}
```

| Field | Rule |
|---|---|
| `title` | required; 1 to 256 characters, not only spaces |
| `body` | optional; up to 1,048,576 characters; default `""` |
| `labels` | optional; up to 20 different labels, each 1 to 64 characters; case-sensitive |
| `assignee` | optional; 1 to 128 characters, or `null` for none. Free text: there is no user directory |
| `creator` | optional; 1 to 128 characters. Defaults to your token's id. It is whatever you send: the service does not verify it |

- An `Idempotency-Key` header (1 to 128 characters) is required.
- A new issue is always `open` at `revision` 1. `state` is not a create field.
- The namespace must exist (`404`) and not be archived (`409 archived`).
- A character is a Unicode code point: an emoji counts as one.
- An issue's `namespace` is the namespace's name in lower case; `key` keeps the casing you created it with.

Creating the same issue again:

| Same key, same `Idempotency-Key` | `200` and the issue as it was first created. The retried body is not compared |
|---|---|
| **Same key, different `Idempotency-Key`** | **`409 conflict`. The issue already exists: `GET` it** |

### Read

```
GET /v1/namespaces/docs/issues/fix-login
If-None-Match: "1"

304
ETag: "1"
```

The `ETag` is the revision. `If-None-Match` with the current one (or `*`) answers `304`. Compare ETags weakly: an intermediary may send `W/"2"` for `"2"`.

### Change

```
PATCH /v1/namespaces/docs/issues/fix-login
If-Match: "1"
Idempotency-Key: p1
{"state":"closed","assignee":null}

200
ETag: "2"
X-Indexed: true
X-Read-Token: <32 hex>
{"key":"Fix-Login", ... "state":"closed","assignee":null, ... "revision":2}
```

| Field | Rule |
|---|---|
| `title`, `body`, `labels` | as on create. `labels` replaces the whole list |
| `state` | `"open"` or `"closed"` |
| `assignee` | a string, or `null` to clear it |

- Send only the fields to change, and at least one.
- **`If-Match: "<revision>"` makes the change conditional.** If the issue has moved on: `412 precondition_failed`. Read it again and retry. Without `If-Match`, or with `If-Match: *`, the last write wins. `"3"`, `W/"3"` and `3` are all accepted.
- Setting a field to the value it already has changes nothing and does not raise `revision`.
- `revision` goes up by one on every change, including adding or removing a comment.

### Retrying

Use a fresh `Idempotency-Key` for each logical write, and re-send the same key when you retry it after a timeout or a `503`.

| Write | A retry with the same key | Remembered |
|---|---|---|
| Create an issue or namespace | `200`, the thing as first created | for ever |
| Add a comment | `200`, the same comment | for ever |
| Patch | `200`, the issue as it is now; nothing changes | while the key is among the issue's 64 most recent writes, keyed or not |

A replayed patch changes nothing even when other writes landed in between:

```
PATCH  Idempotency-Key: K1  {"title":"A"}   -> 200  ETag "3"  title A
PATCH  Idempotency-Key: K2  {"title":"B"}   -> 200  ETag "4"  title B
PATCH  Idempotency-Key: K1  {"title":"A"}   -> 200  ETag "4"  title B   (the replay changed nothing)
```

A key is scoped to the thing it is sent to, not to your account. A key re-used with a different body is still a replay: the new body is not applied.

## Comments

```
POST /v1/namespaces/docs/issues/fix-login/comments
Idempotency-Key: c1
{"body":"hello"}

201
X-Read-Token: <32 hex>
{"seq":1,"author":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","body":"hello",
 "created_at":"2026-12-05T19:07:39.256Z","updated_at":"2026-12-05T19:07:39.256Z"}
```

| | Request | Answer |
|---|---|---|
| Add | `POST .../comments` `{"body": "...", "author": "..."}` | `201`; `200` on a replay |
| List | `GET .../comments?per_page=30&after=0` | `200` `{"items":[...]}` |
| Edit | `PATCH .../comments/{seq}` `{"body": "..."}` | `200` |
| Remove | `DELETE .../comments/{seq}` | `204` |

- `body` is 1 to 1,048,576 characters. `author` is optional (1 to 128 characters), defaults to your token's id, and cannot be changed later.
- `seq` counts up from 1 within an issue and is never reused.
- **Paging:** `per_page` is 1 to 100 (default 30). Follow `Link: <...>; rel="next"` until a response has no `Link` header.
- Adding or removing a comment changes the issue's `comment_count`, `revision` and `updated_at`. Editing one changes none of them.
- Comments cannot be added, edited or removed in an archived namespace (`409 archived`).

## Lists

```
GET /v1/namespaces/docs/issues?state=all&per_page=2
X-Read-Token: <32 hex>

200
ETag: "018e0340.5c411a91"
Link: <https://issues.ivar.workers.dev/v1/namespaces/docs/issues?state=all&per_page=2&after=7e3d1428.WzE3OT...>; rel="next"
{"items":[{"key":"third","namespace":"docs","title":"Third","state":"open","labels":[],"assignee":null,
           "creator":"ce9b6126-...","comment_count":0,"created_at":"...","updated_at":"...","revision":1},
          {"key":"second", ...}],
 "counts":{}}
```

| Parameter | Values | Default |
|---|---|---|
| `state` | `open`, `closed`, `all` | `open` |
| `labels` | one label; items must carry it | |
| `assignee` | exact match | |
| `creator` | exact match | |
| `since` | ISO 8601 timestamp; items updated at or after it | |
| `sort` | `created`, `updated` | `created` |
| `direction` | `asc`, `desc` | `desc` |
| `per_page` | 0 to 100 | 30 |
| `after` | the cursor from a `Link` header | |

- **Paging:** follow `Link: <...>; rel="next"` until there is no `Link` header. A cursor belongs to the query that produced it: used with different filters or order it is a `400`.
- **Items carry no `body`.** Read the issue for that.
- **Size:** `per_page=0` returns `{"items":[],"counts":{"total":3}}`. `total` is an estimate of all issues in the namespace, whatever their state; filters do not apply to it. For an exact or filtered count, page through.
- **`ETag`:** equal ETags mean equal responses. An ETag is specific to the exact query, so `If-None-Match` answers `304` only for the query that produced it:

  ```
  GET ...?state=all&labels=bug   If-None-Match: "018e0340.b372b999"   -> 304
  GET ...?state=closed           If-None-Match: "018e0340.b372b999"   -> 200  ETag "018e0340.8f328c04"
  ```

- A misspelled parameter is refused, not ignored:

  ```
  GET /v1/namespaces/docs/issues?label=bug

  400
  {"error":{"code":"invalid_request","message":"unknown parameter `label`. Known parameters: state, labels, assignee, creator, since, sort, direction, per_page, after"}}
  ```

- Listing a namespace that does not exist is `404`.

### Seeing your own write

A list is built from an index that each issue updates right after it commits. Two response headers on a write tell you where that stands:

| Header | Meaning |
|---|---|
| `X-Indexed: true` | The index had this write before the response was sent |
| `X-Indexed: false` | The write is committed and a `GET` returns it, but it is not in lists yet |
| `X-Read-Token` | Send it back as an `X-Read-Token` request header on your next list: that list is computed fresh, not served from cache |

**If `X-Indexed` was `true` and you send the read token, the list includes that write.** The read token is a freshness hint, not a credential: it grants nothing.

`X-Indexed` appears on writes that change something a list shows. A write that does not (a body-only patch, a change to `list_max_age_seconds`) has no `X-Indexed` header.

When `X-Indexed` is `false`, the index did not confirm within about 200 ms. The index never refuses a write, so this is slowness, not rejection, and the write is normally still on its way: it lands without any action from you. If the index call is lost altogether, the issue sends its row again the next time anything touches it; one `GET` of the issue is enough.

### Read-your-writes, measured

A customer measured this independently on 2026-12-05: 4,999 creates at about 14 per second, each followed at once by a list of the namespace, across 20 new namespaces and several established ones. Half of the lists carried `X-Read-Token`. The service's own traces for that run agree with their figures.

| | Result |
|---|---|
| Creates answered `X-Indexed: true` | 99.74% |
| Lists sent with `X-Read-Token` that missed the new issue | 0 of 2,499 |
| Lists sent without it that missed the new issue | 3 of 2,500 (visible after 0.3 s, 0.8 s and 5.4 s, with no action by the client) |
| Creates answered `503` | 1 (the retry with the same `Idempotency-Key` succeeded) |

The service's traces show 14 creates in that run that answered `X-Indexed: false` (the customer counted 13):

- 8 were the first write to a new namespace, whose index was starting.
- 13 of the index writes completed within 0.4 seconds of the response, most of them before the response had reached the client.
- 1 completed 4.7 seconds after the request: the index object stalled, the issue's 2-second bound on that call expired, and the write finished late. The next touch of that issue confirmed it.

In short: read `X-Indexed`, send `X-Read-Token`, and a list that follows a write includes it. A client that does neither sees its own write about 999 times in 1,000, and the rest within seconds.

## Namespaces

```
PUT /v1/namespaces/Docs
Idempotency-Key: ns-1

201
ETag: "1"
{"name":"Docs","state":"active","list_max_age_seconds":0,"creator":"ce9b6126-...",
 "created_at":"2026-12-05T19:07:36.473Z","updated_at":"2026-12-05T19:07:36.473Z","revision":1}
```

`PATCH /v1/namespaces/{ns}` takes either or both of:

| Field | Rule | Effect |
|---|---|---|
| `archived` | `true` or `false` | Archived: issue creates, patches and all comment writes answer `409 archived`. Reads and lists keep working |
| `list_max_age_seconds` | 0 to 300, default 0 | Lists of this namespace may be served from cache for this long |

- **List freshness is yours to choose.** At 0, every list is revalidated against the index. A higher value makes lists faster and cheaper, and up to that many seconds stale (and as long again while a fresh copy is fetched). A list sent with `X-Read-Token` is always computed fresh, whatever the setting.
- Both settings take up to about 60 seconds to apply everywhere. A new namespace is usable at once from the connection that created it, and within about 5 seconds everywhere.
- If the service cannot read a namespace's settings, it serves that namespace's lists with a 60-second lifetime until it can: a list that is a minute old is better than no list.
- `GET /v1/namespaces` pages and filters like an issue list, with `state` one of `active`, `archived`, `all` (default `all`).

## Tokens

A token belongs to one account and carries a scope, a set of actions and an expiry.

| | Values |
|---|---|
| Scope | `*` (the whole account), `{ns}` (one namespace) or `{ns}/{key}` (one issue), in lower case |
| Actions | `read`, `write`, `admin`, `mint` |
| Lifetime | 1 second to 90 days |

### Your first token

The operator gives you one of two things.

- **An account token.** Use it as is.
- **An operator token.** It does one thing: mint. Use it to mint yourself an account token, naming the account in `acc`. The name is your choice (lower case), and the account exists once a token for it does:

  ```
  POST /v1/tokens
  Authorization: Bearer <operator token>
  {"acc":"readme","scope":"*","act":["read","write","admin","mint"],"ttl_seconds":3600}

  201
  Cache-Control: no-store
  {"token":"<token>","tid":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","acc":"readme","scope":"*",
   "act":["read","write","admin","mint"],"exp":1796501256}
  ```

  Without `acc`: ``400 `acc` is required with an operator token: the name of the account to mint for``. On any other endpoint an operator token gets `403`.

Accounts are isolated: a token for one account gets `404` for another account's namespaces.

### Narrower tokens

Any token with the `mint` action can mint tokens that do less than it does:

```
POST /v1/tokens
Authorization: Bearer <a token scoped to namespace docs, with read and mint>
{"scope":"docs/fix-login","act":["read"],"ttl_seconds":60}

201
{"token":"<token>","tid":"32bb7188-9639-4e47-823a-9257914b4919","acc":"readme","scope":"docs/fix-login","act":["read"],"exp":1796497721}
```

A minted token never exceeds its parent: same account, a scope inside the parent's, a subset of its actions, and an expiry no later than the parent's. Asking for more is `403`. The namespace or issue need not exist yet. Keep `tid` and `exp` from the response: you need both to revoke the token.

### Revoking

Needs `admin` on scope `*`. Send exactly one of two forms:

```
POST /v1/tokens/revoke   {"tid":"<token id>","exp":1796497721}     one token
POST /v1/tokens/revoke   {"before":1796490000}                      every token issued before this Unix time

200
{"revoked_before":0,"revoked":1}
```

- The answer is the account's revocation state after the call: the `before` mark in force, and how many single tokens are revoked. It does not say whether the `tid` named a real token.
- **A revocation takes up to 60 seconds to reach every part of the service.** Within that minute the token may be refused on one request and accepted on the next. Count a token as dead 60 seconds after the call.
- **Revoking a token does not revoke the tokens minted from it.** To cut off a whole family, use `before`.

## Errors

```json
{"error":{"code":"invalid_request","message":"`title` must be a string of 1 to 256 characters that is not only spaces"}}
```

`code` is stable and meant for programs. `message` is for people, and for a `400` it names the field, parameter or header and the rule it broke:

```
unknown field `colour`. Known fields: title, body, labels, assignee, creator
`per_page` must be a whole number from 1 to 100
the Idempotency-Key header must be 1 to 128 characters
`after` must be the cursor from the Link header of this same query
```

| Status | `code` | Meaning | What to do |
|---|---|---|---|
| 200 | | Success, or a replayed write | |
| 201 | | Created | |
| 204 | | Comment removed | |
| 304 | | Unchanged since the `ETag` you sent | Use your copy |
| 400 | `invalid_request` | A field, parameter or header is unknown or invalid | Read `message`, fix the request |
| 400 | `invalid_name` | A name has a character outside `A-Z a-z 0-9 . _ -`, or is too long | Fix the name |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | The token is missing or not accepted | Get a new token |
| 403 | `forbidden` | The token's scope or actions do not cover this | Use a token that does |
| 404 | `not_found` | No such namespace, issue, comment or path | |
| 405 | `method_not_allowed` | The path exists, under the methods in `Allow` | |
| 409 | `conflict` | The key exists and was created with another `Idempotency-Key` | `GET` it: it is already there |
| 409 | `archived` | The namespace is archived | |
| 412 | `precondition_failed` | `If-Match` is not the current revision | Read again, then retry |
| 500 | `internal` | A bug in the service. It is recorded | Report it |
| 503 | `unavailable`, `list_unavailable`, `revocations_unavailable` | Part of the service did not answer within its time bound | Retry with backoff and the same `Idempotency-Key` |

## Limits

| | |
|---|---|
| Namespace name | 64 characters |
| Issue key | 128 characters |
| `Idempotency-Key` | 1 to 128 characters |
| Title | 256 characters |
| Body, comment body | 1,048,576 characters |
| Labels | 20 per issue, 64 characters each |
| `assignee`, `creator`, `author` | 128 characters |
| `per_page` | 100 |
| Token lifetime | 90 days |
| Patch replay memory | an issue's 64 most recent writes |

Field lengths are counted in Unicode code points. There is no request rate limit today.

Every response carries `Cache-Control: private, no-cache` (`no-store` when it holds a token): a client may keep a copy and must revalidate it with the `ETag`.

## Reliability

| | |
|---|---|
| **Indicator** | The share of requests answered without a server error. A `4xx` is the client's and counts as good; any `5xx` counts as bad |
| **Objective** | 99.99% over a rolling 7 days |
| **Error budget** | The remaining 0.01%: 1 request in 10,000 |
| **Alerts** | Burn rate over two windows: page above 14.4x over 1 hour and 5 minutes; ticket above 6x over 6 hours and 30 minutes |
| **Policy** | While the budget is overspent, reliability work comes before features |

- **A `500` is a bug.** The service is built never to answer one; each is recorded and fixed. To date: 0.
- **A `503` means a part of the service did not answer within its time bound.** Every internal call has one (5 seconds at most for a write, 10 for a list), so a request never hangs. A `503` on a write does not say whether the write happened: retry with the same `Idempotency-Key` and the answer is exact.

**Where it stands (2026-12-05):** 99.9675% since launch, 46 bad requests of 141,683 against a budget of 14. The budget is overspent 3.2 times, so the objective is not being met. 34 of the 46 are creates, most from a deliberate overload test; the last 30 minutes of customer traffic had 1 bad request in 10,673.

[`bin/q.ts`](bin/q.ts) computes all of this from production traces, together with the design's invariants (a read touches no index shard, a write touches one issue and at most one shard, no `5xx` other than `503`). It exits non-zero when an invariant fails or an alert fires.

## Performance

Measured in production on 2026-12-05 over 731 requests from one customer:

| | Inside the service, median | At a US client opening a new connection per request, median |
|---|---|---|
| Read one issue | 15 ms | 137 ms |
| List | 30 ms | 144 ms |
| Patch | 66 ms | 180 ms |
| Create an issue | 225 ms | 343 ms |

A create waits up to about 200 ms for the list index to confirm, which is most of its time. Reuse connections: the gap between the two columns is mostly connection setup.

## For agents

- **Derive keys from something stable** in your task (a ticket id, a slug). Re-running your work then addresses the same issues and creates no duplicates.
- **One fresh UUID per logical write** as `Idempotency-Key`, re-sent on every retry of that write.
- **`409 conflict` on create means it already exists.** Read it and carry on. It is not a failure of your run.
- **To change an issue based on what it says:** `GET`, then `PATCH` with `If-Match` set to its `ETag`. On `412`, start again from the `GET`.
- **Before listing what you just wrote,** send the last write's `X-Read-Token`. If any write answered `X-Indexed: false`, `GET` that issue once first.
- **Read the `message` of a `400`.** It names what to fix, and lists the names the endpoint accepts.
- **Size of a namespace:** `per_page=0`. Exact counts: page through.
- **Search is exact-match filters** (`state`, `labels`, `assignee`, `creator`, `since`). There is no text search.

## Known limits

This is pre-release software: the API can change without notice. Open work is tracked in the [issues](https://github.com/ivarvong/issues/issues).

- **Revocation is not instant** (up to 60 seconds) and does not reach tokens minted from the revoked one.
- **A patch retried after 64 later writes** to the same issue is applied as a new change.
- **`counts.total` is an estimate** and ignores filters.
- **`labels` filters on one label.** There is no filter for unassigned issues and no text search.
- **A write whose index call is lost stays unlisted until the issue is next touched** ([#4](https://github.com/ivarvong/issues/issues/4)). `bin/repair.ts` finds and fixes these; it is not yet on a schedule.
- **A namespace's index holds 256 shards of 2 GiB** ([#3](https://github.com/ivarvong/issues/issues/3)).

## How it works

Each issue is its own Durable Object: a single-threaded, strongly consistent unit with its own SQLite database. That object is the source of truth for the issue, which is why one issue is always read current and why a write to one issue never waits on another.

Lists come from index shards, also Durable Objects. An issue has one home shard for life. After an issue commits, it sends its row to that shard and waits up to 200 ms for the answer; that wait is what `X-Indexed` reports. A list reads every shard of the namespace in parallel, merges the pages, and is cached at the edge under a key built from the canonical query.

![A create in production: the gateway, the issue's commit, and the put to its index shard](evidence/img/create-one-home.png)

*One create, traced in production. The issue commits first; the row reaches its shard second.*

A few rules hold the design together:

- **Entity first, index second.** The index is derived. If it is slow or down, writes still commit.
- **Shards never refuse.** A shard reports its size and write rate in every answer; the pool seals full shards and adds new ones. Growth is announced to readers before any writer uses it.
- **Every call between objects has a time bound, is idempotent and is safe to retry.**
- **The state machines are plain functions** ([`src/core/`](src/core)), checked by a model checker that explores interleavings and lost messages ([`test/checker/`](test/checker)), with mutation tests that prove the checker catches each broken rule.
- **Requests are decoded against one declared contract** ([`src/entry/check.ts`](src/entry/check.ts)): what is not declared is refused.

The full design is in [`spec.md`](spec.md). The build log, with every production measurement and every mistake, is in [`notebook/`](notebook/).

## Developing

TypeScript in a deliberately strict style: algebraic data types, exhaustive matches, `Option` in place of `null`, no early returns, enforced by `tsc` and type-aware `oxlint` rules.

```sh
npm install
npm run check          # typecheck, lint, core tests (state machines and model checker)
npm run test:workers   # API tests against a local runtime
npm run dev            # serve locally on :8787
bin/ship.sh            # every gate, then deploy, then smoke-test production
```

| Tool | Does |
|---|---|
| [`bin/examples.ts`](bin/examples.ts) | Runs this document's examples against the live service and prints the exchanges |
| [`bin/smoke.ts`](bin/smoke.ts) | End-to-end check of a deployment |
| [`bin/trace.ts`](bin/trace.ts) | Renders a production trace to a picture |
| [`bin/q.ts`](bin/q.ts) | Checks the invariants, the SLO and its burn-rate alerts against production traces |
| [`bin/audit.ts`](bin/audit.ts), [`bin/repair.ts`](bin/repair.ts) | Compare the index with the issues, and re-list anything missing |

Telemetry is Workers Observability traces plus one wide event per write to a Cloudflare Pipeline. Neither carries tokens, titles or bodies.
