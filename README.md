# Issues

**New here? Start with the [quickstart](docs/quickstart.md).**

An issue tracker you talk to over HTTPS and JSON, built for programs and agents: every write is safe to retry, every refusal says what was wrong, and a single issue is always read current.

```
https://issues.ivar.workers.dev
```

```sh
B=https://issues.ivar.workers.dev
H="Authorization: Bearer $ISSUES_TOKEN"     # see "Tokens" for how to get one

curl -X PUT   "$B/v1/namespaces/backend" -H "$H" -H "Idempotency-Key: namespace-backend"
curl -X PUT   "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H "Idempotency-Key: $(uuidgen)" \
     -d '{"title":"Fix login","labels":["bug"]}'
curl          "$B/v1/namespaces/backend/issues/fix-login" -H "$H"
curl -X PATCH "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H 'If-Match: "1"' \
     -H "Idempotency-Key: $(uuidgen)" -d '{"state":"closed"}'
curl          "$B/v1/namespaces/backend/issues?state=all" -H "$H"
```

This is pre-release software: the shape of the API may change, and every change is announced on [issue #35](https://github.com/ivarvong/issues/issues/35): subscribe to it. Report problems and ask questions in a [new issue](https://github.com/ivarvong/issues/issues/new). The examples below are real exchanges with the production service, captured on 2026-12-05.

**Contents:** [What you can rely on](#what-you-can-rely-on) · [Conventions](#conventions) · [Authentication](#authentication) · [Endpoints](#endpoints) · [Writes](#writes) · [Issues](#issues) · [Comments](#comments) · [Lists](#lists) · [Namespaces](#namespaces) · [Tokens](#tokens) · [Errors](#errors) · [Limits](#limits) · [Reliability](#reliability) · [For agents](#for-agents) · [Known limits](#known-limits)

## What you can rely on

1. **You choose the key, and the key is the identity.** `PUT .../issues/{key}` creates the issue with that key. There are no sequence numbers. Without a natural key, `POST .../issues` generates a UUID.
2. **Every write is safe to retry.** Send an `Idempotency-Key` header and re-send it on a retry: the write happens once. A key re-used for a different request is refused, never guessed at.
3. **One issue is always read current.** A `GET` of an issue returns the latest committed revision. Lists are derived and can trail a write for a moment; you can ask for a list that includes your own write, and every write reaches the lists without your help.
4. **Nothing is silently ignored.** An unknown field, an unknown query parameter, an invalid value, or a body where none belongs is a `400` that names the problem.
5. **Nothing is deleted.** Issues are closed and namespaces are archived. Only comments can be removed.
6. **Overload slows lists, never writes.** A write commits in the issue itself. If the list index is slow, the write still succeeds and tells you it is not listed yet.

## Conventions

- **Names.** A namespace name is 1 to 64 characters and an issue key 1 to 128, from `A-Z a-z 0-9 . _ -`. The names `.` and `..` cannot be used. Names are case-insensitive: `Fix-Login` and `fix-login` are the same issue, displayed as first written.
- **Bodies** are JSON objects in UTF-8. Bytes that are not UTF-8, a NUL character or an unpaired surrogate in any string, or nesting deeper than 16 levels, are a `400`: text is stored as sent or not at all. `Content-Type` is not required. `Content-Encoding` is not supported: a body is plain JSON, not compressed. A `GET` takes no body, and neither does a comment `DELETE`: one sent there is a `400`. A body larger than 1 MiB is a `413` on every endpoint. If a JSON object repeats a key, the last one counts, as in any JSON parser.
- **Methods.** Only the methods in the endpoint table exist: `HEAD` and `OPTIONS` are `405`. This is a server-to-server API with no CORS headers, so a browser page cannot call it directly, and none are planned.
- **Timestamps** are ISO 8601, UTC.
- **Lengths** are counted in Unicode code points: an emoji is one character.
- **Caching.** Every response carries `Cache-Control: private, no-cache` (`no-store` when it holds a token): keep a copy if you like, and revalidate it with its `ETag`. A list of comments has no `ETag`.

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

## Endpoints

| Method and path | Action needed | `Idempotency-Key` | Does |
|---|---|---|---|
| `PUT /v1/namespaces/{namespace}` | `admin` | required | Create a namespace. Optional body: where its data lives |
| `GET /v1/namespaces/{namespace}` | `read` | | Read a namespace |
| `GET /v1/namespaces/{namespace}/audit` | `admin` | not taken (`400`) | Operations: compare one index shard with its issues. Takes `shard`, `limit` (1 to 100) and `after`; any other parameter is a `400`. Its answer names internal objects and may change without notice |
| `PATCH /v1/namespaces/{namespace}` | `admin` | optional | Archive, un-archive |
| `GET /v1/namespaces` | `read` on scope `*` | | List namespaces |
| `GET /v1/export` | `read` on scope `*` | not taken (`400`) | [Export](#export) everything the account holds, a page at a time |
| `PUT /v1/namespaces/{namespace}/issues/{key}` | `write` | required | Create an issue under your key |
| `POST /v1/namespaces/{namespace}/issues` | `write` | required | Create an issue under a generated UUID |
| `GET /v1/namespaces/{namespace}/issues/{key}` | `read` | | Read an issue |
| `PATCH /v1/namespaces/{namespace}/issues/{key}` | `write` | optional | Change an issue |
| `GET /v1/namespaces/{namespace}/issues` | `read` | | List issues |
| `POST .../issues/{key}/comments` | `write` | optional | Add a comment |
| `GET .../issues/{key}/comments` | `read` | | List comments |
| `PATCH .../issues/{key}/comments/{seq}` | `write` | optional, changes nothing | Edit a comment. Idempotent as it is |
| `DELETE .../issues/{key}/comments/{seq}` | `write` | optional, changes nothing | Remove a comment. Idempotent as it is. No body |
| `POST /v1/tokens` | `mint` | not taken (`400`) | Mint a narrower token |
| `POST /v1/tokens/revoke` | `admin` on scope `*` | not taken (`400`) | Revoke tokens |
| `GET /v1/tokens/self` | none: any valid token | not taken (`400`) | [What your token is](#your-token): its id, scope, actions and expiry |
| `GET /v1/tokens` | `admin` on scope `*` | not taken (`400`) | [List the account's tokens](#listing-tokens) |

A known path with the wrong method answers `405` with an `Allow` header. A path that does not exist, including one with a trailing slash, is `404`.

## Writes

Three things are common to every write.

### Retrying: `Idempotency-Key`

Use a fresh key (1 to 128 characters, a UUID is ideal) for each logical write, and re-send the same key when you retry after a timeout or a `503`. Where the key is optional, send it anyway: without it a retry is a second write.

| Write | A retry with the same key | Remembered |
|---|---|---|
| Create an issue or namespace | `200` and the thing as it is now. Nothing is created or changed | for ever |
| Add a comment | `200` and that comment as it is now. If the comment has since been removed: `409`, and nothing is added | for ever |
| Patch an issue or namespace | `200` and the thing as it is now. Nothing changes | for 24 hours (and at most its 1,024 most recent patches) |

Editing or removing a comment is idempotent as it is: an edit sets the body, so sending it twice leaves the same comment, and a remove retried after it succeeded is a `204` again and changes nothing (a `seq` is never reused, so the issue knows the comment was there). Removing a `seq` that was never given is a `404`. Both accept an `Idempotency-Key`, so one rule holds for every write: send a key. There it is checked like any other (1 to 128 characters, or `400`) and changes nothing.

- A key belongs to the thing it was sent to. The same key on two issues is two writes.
- A retry is the same key with the same body. **The same key with a different body is `422 key_reused`**, and nothing is applied: a key names one request. That includes a patch sent with the key the issue was created with. Comments have their own keys: a comment add may reuse a create or patch key. Bodies are compared as JSON values, so key order and spacing do not matter; `{"labels":["a","b"]}` and `{"labels":["b","a"]}` are different bodies.
- A patch that changes nothing still uses up its key.
- A create or a comment that the service had to send twice internally still answers `201`: the second send knows the first was its own. The one exception is rare: if the issue's object was restarted between the two sends, the answer is `200`. Either way the write happened once, and the body is the thing as it is.
- A retry of a write that succeeded is answered the same way after the namespace is archived.
- A replayed patch changes nothing even when other writes landed in between:

  ```
  PATCH  Idempotency-Key: K1  {"title":"A"}   -> 200  ETag "3"  title A
  PATCH  Idempotency-Key: K2  {"title":"B"}   -> 200  ETag "4"  title B
  PATCH  Idempotency-Key: K1  {"title":"A"}   -> 200  ETag "4"  title B   (the replay changed nothing)
  ```

### Conditional changes: `If-Match`

Every issue and namespace has a `revision` that goes up by one on each change, and its `ETag` is that revision. `If-Match: "<revision>"` on a `PATCH` applies the change only if nothing else has changed it since; otherwise `412 precondition_failed`, and you read again and retry. Without `If-Match`, or with `If-Match: *`, the last write wins. `"3"`, `W/"3"` and `3` are all accepted.

A create of an issue or a namespace takes no `If-Match`: there is nothing yet to match, so it is a `400`. `If-None-Match: *` on a create is accepted and adds nothing: a create never overwrites. Use `Idempotency-Key` to make a create safe to retry.

A header that an endpoint does not use is refused, not ignored. `If-Match` is taken only by the `PATCH` of an issue or a namespace: on any other write it is a `400` ("this endpoint takes no If-Match header"). `If-None-Match` is taken by a `GET` and by a create: on any other write it is a `400`. Comments have no revision and no `ETag`, so a comment add, edit or remove cannot be conditional: an edit is always last write wins.

### Seeing your own write: `X-Indexed`

A `GET` of an issue or a namespace always returns the latest committed write. A list is built from an index that each issue updates right after it commits, and a write tells you where that stands:

| Response header | Meaning |
|---|---|
| `X-Indexed: true` | The index had this write before the response was sent |
| `X-Indexed: false` | The write is committed and a `GET` returns it, but it is not in lists yet |

**A write that answered `X-Indexed: true` is in every list request sent 10 seconds or more after that write's response.** Once a namespace's index has more than 8 shards, the figure is 20 seconds.

In practice the next list nearly always has it. Where the 10 seconds come from:

- While the index has 8 shards or fewer, no list is answered from a stored copy: every list request reads the index. The one exception is a request that arrives while an identical list (same query, same page) is already being computed: it shares that answer, and that answer may have read the index just before your write. Computing a list normally takes about 30 ms, and it is cut off at 3 seconds, so a list request sent 3 seconds or more after your write cannot share an answer that began before it. The 10 seconds promised leave room above that.
- Past 8 shards a computed list is also reused for 5 seconds, and for up to 5 more while a fresh one is computed behind it: 3 seconds to compute plus 10 of reuse, promised as 20.
- So to list what you just wrote: list, and if the write is not there, list again, until 10 seconds (or 20) have passed since the write answered. To read one issue you just wrote, `GET` it: that is never stale.

When the service is failing, the bound is longer and a list can be older than that:

- If part of the index does not answer, a list is answered from the last complete copy for up to 60 seconds instead of failing: such a list can be 70 seconds behind (75 past 8 shards). After that it is a `503 list_unavailable`.
- If the service cannot read a namespace's state, it reuses that namespace's lists for 60 seconds, and for up to 60 more while a fresh one is computed or while the index does not answer: such a list can be 130 seconds behind.
- 130 seconds is the most in any combination. The response does not say that it was answered from a copy.

Details:

- `X-Indexed` is on every write that changes an issue or a namespace: creates, patches, adding or removing a comment. A comment edit changes neither the issue nor its list item, and carries no `X-Indexed`.
- Issue and comment writes apply to the namespace's issue list. Namespace writes apply to `GET /v1/namespaces`.
- `X-Indexed: false` means the index did not confirm in time: about 500 ms for a create, 200 ms for any other write. The index never refuses a write, so this is slowness, and the write is normally still on its way. If the index call is lost altogether, **the issue sends it again by itself**: after about 2 seconds, then at doubling intervals for up to an hour. You do not need to do anything, and the 10 seconds then count from when the index has the write, which no header reports.
- `X-Read-Token` is gone. Responses do not carry it, and a request that sends it is treated as if it had not.

## Issues

### Create

```
PUT /v1/namespaces/Docs/issues/Fix-Login
Idempotency-Key: k1
{"title":"Fix login","body":"It is broken.","labels":["bug","p1"],"assignee":"sam"}

201
ETag: "1"
X-Indexed: true
{"key":"Fix-Login","namespace":"docs","title":"Fix login","body":"It is broken.","state":"open",
 "labels":["bug","p1"],"assignee":"sam","creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","comment_count":0,
 "created_at":"2026-12-05T19:07:36.770Z","updated_at":"2026-12-05T19:07:36.770Z","revision":1}
```

| Field | Rule |
|---|---|
| `title` | required; 1 to 256 characters, not only spaces |
| `body` | optional; up to 65,536 characters; default `""` |
| `labels` | optional; up to 20 different labels, each 1 to 64 characters; case-sensitive |
| `assignee` | optional; 1 to 128 characters, or `null` for none. Free text: there is no user directory |
| `creator` | optional; 1 to 128 characters. Defaults to your token's id. It is whatever you send: the service does not verify it |

- A new issue is always `open` at `revision` 1. `state` is not a create field.
- The namespace must exist (`404`) and not be archived (`409 archived`).
- In the response, `namespace` is the namespace's name in lower case; `key` keeps the casing you created it with.
- If the key already exists and was created with a different `Idempotency-Key`: `409 conflict`. The issue is already there: `GET` it.

### Read

```
GET /v1/namespaces/docs/issues/fix-login
If-None-Match: "1"

304
ETag: "1"
```

`If-None-Match` with the current `ETag` (or `*`) answers `304`. Send one ETag, in quotes: a list of several never matches. Compare ETags weakly: an intermediary may send `W/"2"` for `"2"`.

### Change

```
PATCH /v1/namespaces/docs/issues/fix-login
If-Match: "1"
Idempotency-Key: p1
{"state":"closed","assignee":null}

200
ETag: "2"
X-Indexed: true
{"key":"Fix-Login","namespace":"docs","title":"Fix login","body":"It is broken.","state":"closed",
 "labels":["bug","p1"],"assignee":null,"creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","comment_count":0,
 "created_at":"2026-12-05T19:07:36.770Z","updated_at":"2026-12-05T19:07:37.391Z","revision":2}
```

| Field | Rule |
|---|---|
| `title`, `body`, `labels` | as on create. `labels` replaces the whole list |
| `state` | `"open"` or `"closed"` |
| `assignee` | a string, or `null` to clear it |

Send only the fields to change, and at least one. Setting a field to the value it already has changes nothing and does not raise `revision`.

## Comments

```
POST /v1/namespaces/docs/issues/fix-login/comments
Idempotency-Key: c1
{"body":"hello"}

201
X-Indexed: true
{"seq":1,"author":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","body":"hello",
 "created_at":"2026-12-05T19:07:39.256Z","updated_at":"2026-12-05T19:07:39.256Z"}
```

| | Request | Answer |
|---|---|---|
| Add | `POST .../comments` `{"body": "...", "author": "..."}` | `201`; `200` on a replay |
| List | `GET .../comments?per_page=30&after=0` | `200` `{"items":[...]}` |
| Edit | `PATCH .../comments/{seq}` `{"body": "..."}` | `200` |
| Remove | `DELETE .../comments/{seq}` | `204` |

- `body` is 1 to 65,536 characters. `author` is optional (1 to 128 characters), defaults to your token's id, and cannot be changed later.
- `seq` counts up from 1 within an issue and is never reused. In a path it is written in plain digits: a sign, a leading zero, a fraction, an exponent or `0` (`-1`, `+1`, `01`, `1.0`, `1e0`) is a `400`.
- Edit and remove take no `If-Match` or `If-None-Match` (`400`): both are idempotent as they are, and an edit is last write wins. All three take an `Idempotency-Key`; on edit and remove it changes nothing.
- **Paging:** `per_page` is 1 to 100 (default 30), `after` is the last `seq` you have. Follow `Link: <...>; rel="next"` until a response has no `Link` header. A page also ends once it holds 1 MiB of comment text (1,048,576 bytes of bodies in UTF-8), so it can hold fewer than `per_page` comments and still have a next page; it always holds at least one. Go by the `Link` header, not by the count.
- Adding or removing a comment changes the issue's `comment_count`, `revision` and `updated_at`. Editing one changes none of them.
- Comments cannot be added, edited or removed in an archived namespace (`409 archived`).

## Lists

```
GET /v1/namespaces/docs/issues?state=all&per_page=2

200
ETag: "9459f170.f622fb00"
Link: <https://issues.ivar.workers.dev/v1/namespaces/docs/issues?state=all&per_page=2&after=c3552e17.WzE3OTY0OTk1MDUwODQsInNlY29uZCJd>; rel="next"
{"items":[
   {"key":"third","namespace":"docs","title":"Third","state":"open","labels":[],"assignee":null,
    "creator":"a0650925-d34b-4284-ae31-416381b08030","comment_count":0,
    "created_at":"2026-12-05T19:38:25.518Z","updated_at":"2026-12-05T19:38:25.518Z","revision":1},
   {"key":"second","namespace":"docs","title":"Second","state":"open","labels":["bug"],"assignee":null,
    "creator":"a0650925-d34b-4284-ae31-416381b08030","comment_count":0,
    "created_at":"2026-12-05T19:38:25.084Z","updated_at":"2026-12-05T19:38:25.084Z","revision":1}],
 "counts":{}}
```

An item is the issue without its `body`.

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

- **Paging by `sort=updated` is not a snapshot:** an issue that changes during the walk moves behind or ahead of your cursor. Walking `desc`, it can be missed; walking `asc`, it can come back a second time, with its newer revision (keep the later copy). To sync everything changed since a time, page with `sort=updated&direction=asc&since=<last updated_at you saw>`, and start the next sync from the last `updated_at` you read. `sort=created` does not have this problem.
- **Paging:** follow `Link: <...>; rel="next"` until there is no `Link` header. A cursor belongs to the query that produced it: used with different filters or order it is a `400`.
- **Size:** `per_page=0` returns `{"items":[],"counts":{"total":3}}`. `total` is an estimate of all issues in the namespace, whatever their state; filters do not apply to it. For an exact or filtered count, page through.
- **`ETag`:** equal ETags mean equal responses. An ETag is specific to the exact query, so `If-None-Match` answers `304` only for the query that produced it.
- A misspelled parameter is refused, not ignored:

  ```
  GET /v1/namespaces/docs/issues?label=bug

  400
  {"error":{"code":"invalid_request","message":"unknown parameter `label`. Known parameters: state, creator, since, sort, direction, per_page, after, labels, assignee"}}
  ```

- Listing a namespace that does not exist is `404`.

## Namespaces

```
PUT /v1/namespaces/Docs
Idempotency-Key: namespace-1

201
ETag: "1"
X-Indexed: true
{"name":"Docs","state":"active","jurisdiction":null,"location_hint":null,
 "creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4",
 "created_at":"2026-12-05T19:07:36.473Z","updated_at":"2026-12-05T19:07:36.473Z","revision":1}
```

`jurisdiction` and `location_hint` say where the namespace's data lives (`null`: not set; see [Data location](#data-location)). A namespace read on its own always carries both; the items of `GET /v1/namespaces` do not.

`PATCH /v1/namespaces/{namespace}` takes one field:

| Field | Rule | Effect |
|---|---|---|
| `archived` | `true` or `false` | Archived: issue creates, patches and all comment writes answer `409 archived`. Reads and lists keep working |

- **List freshness is the service's business, not a setting.** A write that answered `X-Indexed: true` is in every list sent 10 seconds or more after it (20 seconds once the index has more than 8 shards), and nearly always in the next one. See [Seeing your own write](#seeing-your-own-write-x-indexed).
- An archive or un-archive applies everywhere within about 30 seconds. Until then a write may be refused on one request and accepted on the next. A new namespace is usable everywhere within about 10 seconds: until then a request may answer `404` "no such namespace" (a namespace that was just asked for and did not exist is remembered as missing for up to 5 seconds in the cache and 5 more in each server's memory).
- Both bounds hold while the service is healthy. If the record cannot be read at all (an outage of the object that holds it), the service keeps working from the last copy it read instead of refusing every request, for up to 2 hours: 1 hour in the cache, then 1 hour in each server's memory. A change that had not yet spread when the outage began is not in force until the outage ends or that time runs out. With no copy left, requests are refused with `503`.
- If the service cannot read a namespace's state, it reuses that namespace's lists for up to 60 seconds (up to 120 while a fresh one is computed) until it can.

`GET /v1/namespaces` lists them:

```
GET /v1/namespaces?per_page=1

200
ETag: "4f3cd93a.a14847cb"
Link: <https://issues.ivar.workers.dev/v1/namespaces?per_page=1&after=67e7e14c.WzE3OTY0OTk1MDMwMjIsImRvY3MtbXhhdGYzcmsiXQ>; rel="next"
{"items":[{"name":"Docs","state":"active","creator":"a0650925-d34b-4284-ae31-416381b08030",
           "created_at":"2026-12-05T19:38:23.022Z","updated_at":"2026-12-05T19:38:23.022Z","revision":1}],
 "counts":{}}
```

An item is the namespace without `jurisdiction` and `location_hint`. The list takes `state` (`active`, `archived`, `all`; default `all`), `creator`, `since`, `sort`, `direction`, `per_page` and `after`, with the same meaning and paging as an issue list.

## Export

Everything your account holds can be taken out, and put back: every namespace (archived ones too, with where
its data lives), every issue with all its fields, and every comment.

```
GET /v1/export?per_page=3

200
Link: <https://issues.ivar.workers.dev/v1/export?per_page=3&after=eyJ0IjoiY29tbWVudHMiLC...>; rel="next"
{"items":[
 {"kind":"namespace","name":"Docs","state":"active","jurisdiction":null,"location_hint":null,
  "creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4",
  "created_at":"2026-12-05T19:07:36.473Z","updated_at":"2026-12-05T19:07:36.473Z","revision":1},
 {"kind":"issue","key":"Fix-Login","namespace":"docs","title":"Fix login","body":"It is broken.","state":"open",
  "labels":["bug","p1"],"assignee":"sam","creator":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4","comment_count":2,
  "created_at":"2026-12-05T19:07:36.770Z","updated_at":"2026-12-05T19:07:39.801Z","revision":3},
 {"kind":"comment","namespace":"docs","key":"Fix-Login","seq":1,"author":"ce9b6126-588f-4138-a0f0-c4d8901b4cb4",
  "body":"hello","created_at":"2026-12-05T19:07:39.256Z","updated_at":"2026-12-05T19:07:39.256Z"}]}
```

- **Who:** a token with `read` on the whole account (scope `*`). A token scoped to a namespace is `403`: list and read that namespace instead.
- **Items** carry `kind` and then exactly the fields the thing has when read on its own. A `comment` also names its `namespace` and issue `key`.
- **Order:** a namespace, then each of its issues, each followed by its comments in `seq` order; then the next namespace. A thing always comes after what it belongs to.
- **Paging:** `per_page` is 1 to 100 (default 100) and counts items of every kind. Follow `Link: <...>; rel="next"` until a response has none; that is the end. `after` is the cursor from that header and nothing else: any other value is `400`, as is any other parameter. A cursor does not expire.
- **A page can hold fewer items than `per_page`, or none, and still have a next page.** It ends early at 1 MiB of items (it always holds at least one) or when its time is up (about 2 seconds of reading; it answers within about 4). Go by the `Link` header, not by the count.
- **`503 export_unavailable`** (with `Retry-After: 1`): this page could not be read. Send the same request again; no cursor is lost.
- **Format:** pages of JSON, the same `{"items": [...]}` and `Link` as every list, so the paging code you have works. Not one long stream: a page is bounded in size and time, each is retried on its own, and an export that stops resumes from its last cursor.
- **Consistency:** each item is the latest state of that thing when its page was built. An export is not a snapshot of one instant: something written while it runs may or may not be in it, and an issue's `comment_count` can differ by the comments written between reading the issue and reading its comments. Issues are found through the list index, so a write that answered `X-Indexed: false` appears once the index has it. For an exact copy, stop writing, wait 20 seconds, then export.
- **Data location:** a namespace's issues and comments are read inside its jurisdiction, like every other read. The response is assembled where your request arrives.
- An export reads the stored objects themselves, never a cached list.

**Tools.** `bin/export.ts` writes an export to a file and resumes one that stopped; `bin/restore.ts` puts a file back through this API, into the same account or another, and can be run again without creating anything twice. A restore keeps names, titles, bodies, state, labels, assignees, creators, comment order, authors and where data lives. It does **not** keep `created_at`, `updated_at`, `revision`, a comment's `seq` (comments are renumbered from 1), or a namespace's `creator`: the API does not let a client set them. [docs/export.md](docs/export.md) has the full list and the restore drill.

## Tokens

A token belongs to one account and carries a scope, a set of actions and an expiry.

### Minting

```
POST /v1/tokens
{"scope":"docs/fix-login","actions":["read"],"ttl_seconds":60}

201
Cache-Control: no-store
{"token":"<token>","token_id":"32bb7188-9639-4e47-823a-9257914b4919","account":"readme","scope":"docs/fix-login","actions":["read"],
 "issued_at":"2026-12-05T19:47:41.512Z","expires_at":"2026-12-05T19:48:41.000Z"}
```

| Field | Rule |
|---|---|
| `scope` | required. `*` (the whole account), `{namespace}` (one namespace) or `{namespace}/{key}` (one issue), in lower case. The names follow the same rule as in a path: `.` and `..` are a `400` |
| `actions` | required. A non-empty list from `read`, `write`, `admin`, `mint` |
| `ttl_seconds` | required. 1 to 7,776,000 (90 days). There is no default |
| `jurisdiction` | optional, operator token only. `eu`, `us` or `fedramp`. See [Data location](#data-location) |
| `location_hint` | optional, operator token only. `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr`, `me` |
| `account` | required with an operator token: the account to mint for. With any other token it may be left out, or must be that token's own account |

- Actions are separate, with one overlap: every write answers with the thing written, so a token with `write` and no `read` sees an issue whenever it patches it.
- Any token with the `mint` action can mint. The new token never exceeds its parent: same account, a scope inside the parent's, a subset of its actions, and an expiry no later than the parent's. Asking for more is `403`. Expiries are rounded down to whole seconds, so a `ttl_seconds` that reaches past the parent's lifetime by less than one second (each counted from its own `issued_at`, before rounding) is not refused: the new token gets the parent's `expires_at`. So minting with your own token's `ttl_seconds`, or with what it had left a moment ago, succeeds. One second or more past it is `403`.
- The namespace or issue named by the scope need not exist yet.
- Keep `token_id` from the response: you need it to revoke the token. If it is lost, an admin finds it in [the list](#listing-tokens). `issued_at` is what you revoke `before` when this token replaces older ones (see [Revoking](#revoking)).
- `expires_at` is the truth: it falls on a whole second, up to one second sooner than `ttl_seconds` after `issued_at`, and is the parent's own `expires_at` when the parent would expire first.
- Every mint is recorded in the account before the token is returned. If the record cannot be written the mint is `503` with `Retry-After: 1` and no token is issued: send it again (each attempt mints a new token).

### Your token

Any valid token can ask what it is. It needs no action, and a revoked or expired token gets `401` here as everywhere.

```
GET /v1/tokens/self

200
{"token_id":"e2601c6e-3c89-400d-a000-3181b50688e2","account":"readme","scope":"web","actions":["read","write"],
 "issued_at":"2026-12-07T02:13:34.214Z","expires_at":"2026-12-07T02:14:34.000Z","root_issued_at":"2026-12-07T02:13:34.193Z",
 "jurisdiction":null,"location_hint":null,
 "parent":"0b0d74fa-bedc-43f3-8d5f-a6db70859a86","ancestors":["0b0d74fa-bedc-43f3-8d5f-a6db70859a86"]}
```

- `parent` is the token that minted this one, and `ancestors` its whole line, oldest first: revoking any of them revokes this token. Both are empty (`null`, `[]`) for a token the operator minted.
- `root_issued_at` is the `issued_at` of the operator-minted token at the top of its family: what a `{"before": ...}` revocation is judged on.
- `jurisdiction` and `location_hint` are the account's place, `null` when not set.
- The answer never contains the token itself.

### Listing tokens

Needs `admin` on scope `*`. Lists every token minted in the account that has not expired, oldest first, revoked ones included:

```
GET /v1/tokens?per_page=1

200
Link: <https://issues.ivar.workers.dev/v1/tokens?per_page=1&after=eyJpc3N1ZWRfYXQiOjE3OTY2MDk2MTQxOTMsInRva2VuX2lkIjoiMGIwZDc0ZmEtYmVkYy00M2YzLThkNWYtYTZkYjcwODU5YTg2In0>; rel="next"
{"items":[{"token_id":"0b0d74fa-bedc-43f3-8d5f-a6db70859a86","parent":null,"scope":"*","actions":["read","write","admin","mint"],
           "issued_at":"2026-12-07T02:13:34.193Z","expires_at":"2026-12-07T02:23:34.000Z","revoked":false,"revocation":null}],
 "recorded_since":"2026-12-07T02:13:34.193Z"}
```

- Each item is what was recorded at mint: `token_id`, `parent` (the minting token's id, `null` for an operator-minted one), `scope`, `actions`, `issued_at`, `expires_at`. Never the token or anything it could be rebuilt from.
- `revoked` says whether the token would be refused now, judged as when it is presented. `revocation` says why: `{"by":"token_id","token_id":"<id>","revoked_at":"<time>"}` names the token itself or the ancestor whose revocation covers it; `{"by":"before","before":"<time>"}` is the account's time mark ([Revoking](#revoking)); `null` when not revoked. Revoke a listed token by its `token_id`.
- `per_page` is 1 to 100 (default 30). When there are more, the `Link` header has the next page (`rel="next"`); its `after` is opaque. Any other parameter is a `400`.
- **Only tokens minted since the account began recording are listed.** Recording started with the deploy of this endpoint; `recorded_since` is the issue time of the first token the account recorded (`null` if none was). Every token issued since is listed. A token minted earlier is not, and cannot be: its details exist only in the token. To be rid of one of those whose `token_id` is lost, [rotate](#revoking) (which ends its whole family and every other family rooted earlier) or let it expire.
- A narrower token is `403`.

### Data location

Where data lives is set **per namespace**, when the namespace is created, and never changes:

```
PUT /v1/namespaces/eu-support        Idempotency-Key: ...
{"jurisdiction":"eu","location_hint":"weur"}
```

- **`jurisdiction`** (`eu`, `us`, `fedramp`) is a guarantee about storage. Every issue and comment in the namespace, and the index its lists are read from, is stored and processed inside that jurisdiction and never moves out of it.
- **`location_hint`** (`wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr`, `me`) asks for the namespace's issues to be created near a region. It is best effort, and `sam`, `afr` and `me` currently place in a neighbouring region.
- **The jurisdiction is binding and the location hint is best effort.** A hint outside the jurisdiction (`{"jurisdiction":"eu","location_hint":"enam"}`) is accepted and shown on the namespace, and has no effect: the data stays in the jurisdiction.
- Both are optional and shown on the namespace (`null` when not set). To leave one unset, omit the field: `null` is what a read shows, and is not accepted on a create (`400`). Changing them afterwards is `400`: stored data cannot move.
- A namespace created with no body lives where its account does.

**The account's own place.** An operator can mint an account's first token with `jurisdiction` and `location_hint`. That is where the account's namespace records, its list of namespaces and its revocations live, and it is the default for its namespaces. It is inherited by every token minted from that one, and a minted token asking for a different one is `403`. An account name in two jurisdictions is two separate accounts: always mint an account with the same one.

What a jurisdiction does **not** cover:

- A namespace's own record (its name, state, creator and timestamps) lives with the account, not in the namespace's jurisdiction.
- Requests are received and answered at whichever edge location is nearest the caller, anywhere in the world.
- List responses, which include titles, are held in edge caches (normally revalidated on every request, but still stored).
- Telemetry and the per-write event record leave the jurisdiction. They carry account, namespace and issue names, labels, assignee and creator, never titles, bodies or comments.

### Your first token

The operator gives you one of two things.

- **An account token.** Use it as is.
- **An operator token.** It does one thing: mint. Mint yourself an account token with it, naming the account in `account`. The name is your choice (lower case), and the account exists once a token for it does:

  ```
  POST /v1/tokens
  Authorization: Bearer <operator token>
  {"account":"readme","scope":"*","actions":["read","write","admin","mint"],"ttl_seconds":3600}
  ```

  On any other endpoint an operator token gets `403`.

Accounts are isolated: a token for one account gets `404` for another account's namespaces.

### Revoking

Needs `admin` on scope `*`. Send exactly one of two forms:

```
POST /v1/tokens/revoke   {"token_id":"<token id>"}                 that token, and every token minted from it
POST /v1/tokens/revoke   {"before":"2026-12-05T19:47:41.512Z"}     every token family first issued before this time

200
{"revoked_before":"1970-01-01T00:00:00.000Z","revoked":1}
```

Tokens come in **families**: a token minted by the operator, and every token minted from it, and from those, at any depth. A token minted from another belongs to that token's family for good, whenever it is minted. Both forms of revocation follow the family, so a revoked token cannot outlive its revocation by minting a new one.

- `token_id` is the UUID returned at mint, in upper or lower case. A lost one is in [the list](#listing-tokens), for tokens minted since the account began recording. A single-token revocation is held for 90 days, the longest a token can live, and counts toward the limit of 1,000 for that long.
- `before` is an ISO 8601 timestamp with a zone, read to the millisecond, such as an `issued_at` from a mint. It revokes every token whose family's first token (the operator-minted one) was issued **strictly before** it: all of that family, including tokens minted from it after `before`, and after the call. A token's own issue time plays no part. A number, or a time more than 60 seconds ahead, is a `400`. A time slightly ahead (a fast clock) is taken as now. The mark only moves forward: an earlier `before` than the one in force changes nothing.
- **To rotate:** have the operator mint a replacement, then revoke `before` the replacement's `issued_at`. The replacement and everything minted from it keep working; every older family stops. The replacement must come from the operator: a token minted from the one being replaced is in its family and stops with it. `{"before": <now>}` revokes every family first issued before that millisecond, the caller's included.
- `before` is exclusive, and issue times are whole milliseconds. Two operator-minted tokens can carry the same `issued_at`, and then no `before` separates them: that `issued_at` keeps both, and anything later ends both. So before rotating, compare the replacement's `issued_at` with the old token's. If they are equal, revoke the old one by `token_id`. A token issued in the very millisecond of a `{"before": <now>}` is likewise kept.
- The answer is the account's revocation state after the call: the `before` mark in force (`1970-01-01T00:00:00.000Z` when none was ever set), and how many single tokens are revoked. It does not say whether the `token_id` named a real token.
- **A revocation is in force everywhere within about 30 seconds** while the service is healthy. Until then the token may be refused on one request and accepted on the next.
- **During an outage a revoked token can keep working for longer.** If the record cannot be read at all (an outage of the object that holds it), the service keeps working from the last copy it read instead of refusing every request, for up to 2 hours: 1 hour in the cache, then 1 hour in each server's memory. A revocation that had not yet spread when the outage began is not in force until the outage ends or that time runs out. With no copy left, requests are refused with `503`.
- **Revoking a token by `token_id` revokes every token minted from it,** and from those, at any depth, whenever they were or will be minted. Tokens it was minted from, and their other children, are not affected. A token can be at most 8 generations from an operator-minted one; a mint past that is `403`.

## Errors

```json
{"error":{"code":"invalid_request","message":"`title` must be a string of 1 to 256 characters that is not only spaces"}}
```

`code` is stable and meant for programs. `message` is for people and says what to fix:

```
unknown field `colour`. Known fields: title, body, labels, assignee, creator
`per_page` must be a whole number from 1 to 100
the Idempotency-Key header must be 1 to 128 characters
`after` must be the cursor from the Link header of this same query
this issue already exists and was created with a different Idempotency-Key: GET it
If-Match is not the current revision of this issue: read it again, then retry
```

| Status | `code` | Meaning | What to do |
|---|---|---|---|
| 200 | | Success, or a replayed write | |
| 201 | | Created | |
| 204 | | Comment removed | |
| 304 | | Unchanged since the `ETag` you sent | Use your copy |
| 400 | `invalid_request` | A field, parameter, header, body or comment `seq` is unknown, invalid or not taken by the endpoint | Read `message`, fix the request |
| 400 | `invalid_name` | A name is too long or has a character outside `A-Z a-z 0-9 . _ -` | Fix the path |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | The token is missing or not accepted | Get a new token |
| 403 | `forbidden` | The token's scope or actions do not cover this; or a mint asks for more than the minting token holds, such as a `ttl_seconds` reaching a second or more past its expiry | Use a token that does, or ask for less |
| 404 | `not_found` | No such namespace, issue, comment or path. `message` says which: a read, list or write in a namespace that does not exist says "no such namespace" | |
| 405 | `method_not_allowed` | The path exists, under the methods in `Allow` | |
| 409 | `conflict` | The key exists and was created with another `Idempotency-Key`; or a comment add is retried after its comment was removed | It already happened: `GET` it |
| 409 | `archived` | The namespace is archived | |
| 409 | `revocation_limit` | The account already holds 1,000 single-token revocations | Revoke by time with `{"before": ...}` |
| 412 | `precondition_failed` | `If-Match` is not the current revision | Read again, then retry |
| 413 | `payload_too_large` | The request body is larger than 1 MiB (1,048,576 bytes), on any endpoint | Send a smaller body |
| 422 | `key_reused` | This `Idempotency-Key` was already used here with a different body | Use a new key for a new write |
| 429 | `rate_limited` | The account sent more reads or writes in a minute than its [rate limit](#rate-limits) allows. Nothing was read or written | Wait the `Retry-After` seconds (60), then send the same request again, with the same `Idempotency-Key` |
| 500 | `internal` | A bug in the service. It is recorded | Report it |
| 503 | `unavailable`, `list_unavailable`, `export_unavailable`, `revocations_unavailable` | Part of the service did not answer within its time bound | Retry after the `Retry-After` the response carries (1 second), with backoff and the same `Idempotency-Key` |

## Limits

| | |
|---|---|
| Namespace name | 64 characters |
| Issue key | 128 characters |
| `Idempotency-Key` | 1 to 128 characters |
| Title | 256 characters |
| Body, comment body | 65,536 characters |
| Labels | 20 per issue, 64 characters each |
| `assignee`, `creator`, `author` | 128 characters |
| Request body | 1 MiB (1,048,576 bytes); a larger one is refused with `413 payload_too_large` before it is parsed |
| `per_page` | 100 |
| Export page | 100 items and 1 MiB (1,048,576 bytes) of items; it always holds at least one |
| Comment text in one page of comments | 1 MiB (1,048,576 bytes of bodies in UTF-8); a page ends early and `Link` gives the next |
| Token lifetime | 90 days |
| Patch replay memory | 24 hours, at most 1,024 patches per issue |
| Single-token revocations held at once | 1,000 per account; each is held for 90 days, the longest a token can live |

| Requests | 1,200 reads and 300 writes a minute per account; see [Rate limits](#rate-limits) |

## Rate limits

Each account has two allowances, counted apart, so that one runaway client cannot slow the service or run up its cost for everyone else:

| | A minute, per account |
|---|---|
| Reads (`GET`) | 1,200 |
| Writes (every other method: creates, changes, comments, namespaces, mints and revocations) | 300 |

Both are far above what a person or a coding agent working hard sends: ten agents at once, each with a few calls in flight, is about 300 requests a minute, mostly reads. A loop that creates issues one after another stays under the write allowance.

A request over the allowance is answered `429 rate_limited`, in the usual error shape, with `Retry-After: 60`. Nothing was read or written for it, so the same request (with the same `Idempotency-Key`, for a write) is safe to send again. What to do:

- **Wait the `Retry-After` seconds before the next request**, then go on. Do not retry at once in a loop: a refused request does not count, but neither does it move you forward.
- **Spread out a bulk job** (an import, a restore) rather than sending it as fast as it will go, and pause on the first `429` rather than letting every worker hit it.

The allowances are approximate, and are a protection for the service rather than a promise either way. Each Cloudflare location keeps its own counts ([Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/#accuracy): "approximate", "eventually consistent"), so requests sent through several locations at once are counted in each, and one location can let more through than the figure. What we have measured: from one location the 302nd write in a minute was refused, sent over 1 connection and over 8; from another, one account sent 678 writes in 52 seconds and none was refused ([#36](https://github.com/ivarvong/issues/issues/36)). So do not count on a `429` to pace a bulk job: pace it yourself, under the figures above. A `429` is a refusal, not a failure of the service, and does not count against the [objective](#reliability).

## Reliability

- **A `500` is a bug.** The service is built never to answer one.
- **A `503` means part of the service did not answer within its time bound**, so a request never hangs: a read is answered within 1 second, a write within 2 and a list within 3.5, and a server that must first load your token's revocations and the namespace's record can take up to 2.5 seconds more (3.5, 4.5 and 6 seconds at the very most). Before it answers `503` the service has already tried again where that is safe. Every `503` carries `Retry-After: 1`. A `503` on a write does not say whether the write happened: retry with the same `Idempotency-Key` and the answer is exact.
- **Stored data survives every deploy.** Since 2026-12-06 nothing you store is reset: a change to how data is stored is applied in place ([docs/migrations.md](docs/migrations.md)), and a deploy that would leave stored data out of reach does not pass its own gate. You can take everything out and put it back: see [Export](#export). The service is still in alpha, so the shape of the API may change, with notice on [issue #35](https://github.com/ivarvong/issues/issues/35) before it does: subscribe to it.
- **Objective:** 99.9% of requests answered without a server error while the service is in alpha, and 99.99% at release.
- **Typical latency** inside the service: read 7 ms, list 30 ms, patch 66 ms, create 225 ms (a create waits up to 500 ms for the list index, and normally hears back in about 70 ms). Reuse connections: a new connection (TCP and TLS) added 42 to 47 ms at the median in our measurements, more than the read itself. Many HTTP clients close a connection idle for a few seconds (Node's `fetch` after 4), so a client that calls less often than that pays it every time unless its keep-alive is lengthened.

Current figures, the measurement method and the design are in [docs/internals.md](docs/internals.md). Cache measurements for one object read through Workers Cache are in [docs/workers-cache-reads.md](docs/workers-cache-reads.md).

## For agents

- **Derive keys from something stable** in your task (a ticket id, a slug). Re-running your work then addresses the same issues and creates no duplicates.
- **One fresh UUID per logical write** as `Idempotency-Key`, on every write to a namespace, an issue or a comment, re-sent on every retry of that write. (Minting and revoking a token take none.)
- **`409 conflict` on create means it already exists.** Read it and carry on. It is not a failure of your run.
- **To change an issue based on what it says:** `GET`, then `PATCH` with `If-Match` set to its `ETag`. On `412`, start again from the `GET`.
- **To list what you just wrote,** list, and if the write is missing list again, until 10 seconds have passed since the write answered (20 once the index has more than 8 shards). It is nearly always in the first list. To check one write, `GET` the issue: that is always current. If a write answered `X-Indexed: false`, `GET` that issue once first: any request to an issue makes it send its index entry again.
- **Read the `message` of a `400`.** It names what to fix, and lists the names the endpoint accepts.
- **The `message` of a `404` says what is missing:** "no such namespace" when the namespace does not exist, "no such issue in this namespace" when it does and the issue does not.
- **Size of a namespace:** `per_page=0`. Exact counts: page through.
- **Search is exact-match filters** (`state`, `labels`, `assignee`, `creator`, `since`). There is no text search.

## Known limits

Open work is tracked in the [issues](https://github.com/ivarvong/issues/issues).

- **The token list starts with this deploy.** Tokens minted before an account began recording (`recorded_since`) are not listed, and no endpoint can find them.
- **Revocation and archiving are not instant:** up to about 30 seconds for each, and up to 2 hours if the record that holds them cannot be read during that time (see [Tokens](#tokens) and [Namespaces](#namespaces)).
- **A patch retried more than 24 hours later** is applied as a new change.
- **`counts.total` is an estimate** and ignores filters.
- **`labels` filters on one label.** There is no filter for unassigned issues and no text search.
- **A namespace's list index has no fixed size** ([#3](https://github.com/ivarvong/issues/issues/3)). The index adds shards as it fills; each holds 2 GiB, about 4 million issues at the roughly 0.5 KB per issue measured so far.

---

The source is in this repository: Cloudflare Workers and Durable Objects, in TypeScript. [docs/internals.md](docs/internals.md) covers the design, the measurements and how to work on it.
