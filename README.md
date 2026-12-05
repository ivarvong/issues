# Issues API: everything a client needs

An issue tracker over HTTPS and JSON. You get a token for one account; inside it you create namespaces, and inside a namespace you create issues with comments.

- **Base URL:** `https://issues.ivar.workers.dev`
- **Auth:** `Authorization: Bearer <token>` on every request (RFC 6750). That header is the only place a credential is accepted: not a query parameter, not a body field, not a cookie, not any other header.
- **Bodies:** JSON, `Content-Type: application/json`. Timestamps are ISO 8601 UTC.
- **Errors:** `{"error":{"code":"...","message":"..."}}` with a 4xx or 5xx status.

Every example below was captured from the production service on 2026-12-05. This revision (2026-12-05, evening) describes the service as it behaves today, including the places where it behaves badly: see "Known problems" first.

## Known problems

These were found by a customer on 2026-12-05 ([issue 6](https://github.com/ivarvong/issues/issues/6)). They are not fixed yet. Each is described where it applies below; this is the list to code around.

1. ~~A retried `PATCH` was only recognised if it was the most recent write to that issue.~~ **Fixed 2026-12-05.** A patch re-sent with its `Idempotency-Key` now changes nothing, whatever was written in between, for the issue's 64 most recent keyed writes (see "Change").
2. **Unknown query parameters and body fields are ignored, not rejected.** A misspelled filter (`label=` for `labels=`) returns the unfiltered list with `200`.
3. **A list `ETag` identifies the state of the namespace, not your query.** Reuse an `ETag` only with the exact URL that returned it.
4. **Only a token with scope `*` can mint.** A namespace- or issue-scoped token holding `mint` gets `403`.
5. **Revocation is uneven for about 60 seconds** and does not reach tokens minted from the revoked one (see "Tokens").
6. **Validation errors do not say which field failed.** Each endpoint has one message for every invalid input.

## Authentication

```
GET /v1/namespaces/backend
Authorization: Bearer <token>
```

- No header, or a token that is not accepted: `401` with `WWW-Authenticate: Bearer realm="issues"` (plus `error="invalid_token"` when you sent one).
- A valid token that does not cover the request: `403` with `WWW-Authenticate: Bearer realm="issues", error="insufficient_scope"`.
- The response that carries a newly minted token is `Cache-Control: no-store`. Treat tokens as secrets: never put one in a URL or a log.
- `X-Read-Token` (see "Lists and freshness") is **not** a credential. It is a freshness hint: it grants nothing, and a list sent with one is authorized by your `Authorization` header like any other request.

## Ten-line start

```sh
B=https://issues.ivar.workers.dev
H="Authorization: Bearer $ISSUES_TOKEN"

curl -X PUT  "$B/v1/namespaces/backend" -H "$H" -H "Idempotency-Key: ns-backend"
curl -X PUT  "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H "Idempotency-Key: $(uuidgen)" \
     -H "Content-Type: application/json" -d '{"title":"Fix login","labels":["bug"]}'
curl         "$B/v1/namespaces/backend/issues/fix-login" -H "$H"
curl -X PATCH "$B/v1/namespaces/backend/issues/fix-login" -H "$H" -H 'If-Match: "1"' \
     -H "Content-Type: application/json" -d '{"state":"closed"}'
curl         "$B/v1/namespaces/backend/issues?state=all" -H "$H"
```

## Rules that matter

1. **You choose the key, and the key is the identity.** `PUT .../issues/{key}` creates the issue with that key. There are no sequential numbers. If you have no natural key, `POST .../issues` generates a UUID.
2. **Every create needs an `Idempotency-Key` header** (1 to 128 characters). Retrying with the same key returns the same issue with `200`. A different key for an existing issue returns `409`. So a create is always safe to retry.
   - A key is scoped to the thing it creates, not to your account: the same key on two different issues creates both.
   - A replay returns the issue as first created, even if the retried body is different. No error is raised.
3. **Names** (namespace, issue key) use only `A-Z a-z 0-9 . _ -`. Namespaces are at most 64 characters, keys at most 128. Names are **case-insensitive**: `Fix-Login` and `fix-login` are the same issue, and the casing given at create is what is displayed.
4. **Nothing is deleted.** Issues are closed, namespaces are archived. Only comments can be removed.
5. **Reads of one issue are always current.** Lists are derived and can trail a write briefly (see "Lists and freshness").
6. **Retry on `503` and on a timeout**, with backoff, re-sending the same `Idempotency-Key`. Creates and comment adds are recognised however late the retry. A patch is recognised while its key is among the issue's 64 most recent writes; after that it would be applied as a new change, so do not retry a patch that old.

## Endpoints

| Method and path | Needs | Does |
|---|---|---|
| `PUT /v1/namespaces/{ns}` | `admin` | Create a namespace. `Idempotency-Key` required. No body. `201`, or `200` on replay |
| `GET /v1/namespaces/{ns}` | `read` | Read a namespace |
| `PATCH /v1/namespaces/{ns}` | `admin` | `{"archived": true}` or `false`; `{"list_max_age_seconds": N}` |
| `GET /v1/namespaces` | `read`, scope `*` | List namespaces |
| `PUT /v1/namespaces/{ns}/issues/{key}` | `write` | Create an issue under your key. `Idempotency-Key` required |
| `POST /v1/namespaces/{ns}/issues` | `write` | Create an issue under a generated UUID. `Idempotency-Key` required |
| `GET /v1/namespaces/{ns}/issues/{key}` | `read` | Read an issue (includes `body`) |
| `PATCH /v1/namespaces/{ns}/issues/{key}` | `write` | Change fields. Optional `If-Match` |
| `GET /v1/namespaces/{ns}/issues` | `read` | List issues (no `body`) |
| `POST .../issues/{key}/comments` | `write` | Add a comment |
| `GET .../issues/{key}/comments` | `read` | List comments |
| `PATCH .../issues/{key}/comments/{seq}` | `write` | Edit a comment |
| `DELETE .../issues/{key}/comments/{seq}` | `write` | Remove a comment. `204` |
| `POST /v1/tokens` | `mint`, scope `*` | Mint a narrower token from yours |
| `POST /v1/tokens/revoke` | `admin`, scope `*` | Revoke tokens |

There is no `GET` for a single comment and no `DELETE` for issues or namespaces. A wrong method, a trailing slash or `HEAD` returns `404` (`no such endpoint`), not `405`.

## Issues

### Create

```
PUT /v1/namespaces/Docs/issues/Fix-Login
Idempotency-Key: k1
{"title":"Fix login","body":"It is broken.","labels":["bug","p1"],"assignee":"sam"}

201
ETag: "1"
X-Indexed: true
X-Read-Token: <32 hex characters>
{"key":"Fix-Login","namespace":"docs","title":"Fix login","body":"It is broken.","state":"open",
 "labels":["bug","p1"],"assignee":"sam","creator":"d7bcb93a-...","comment_count":0,
 "created_at":"2026-12-05T18:03:14.401Z","updated_at":"2026-12-05T18:03:14.401Z","revision":1}
```

| Field | Rule |
|---|---|
| `title` | required, 1 to 256 characters |
| `body` | optional, up to 1,048,576 characters, default `""` |
| `labels` | optional, up to 20, each 1 to 64 characters |
| `assignee` | optional string up to 128 characters. Free text: the service has no user directory |
| `creator` | optional string up to 128 characters. Defaults to your token's id (a UUID). It is whatever you send: the service does not verify it |

- **"Characters" are UTF-16 code units**, as in JavaScript's `length`. An emoji usually counts as 2, so a title holds 128 of them.
- Fields not in this table are ignored, including `state` (a create is always `open`), `revision` and `key`.
- A title of only spaces is accepted. Duplicate labels are kept as sent. Labels are case-sensitive.
- Any invalid field returns the same `400` message (`a create needs an Idempotency-Key header and a valid body`); it does not name the field.

- The namespace must exist (`404` otherwise) and not be archived (`409`, code `archived`).
- `state` starts as `open`. `revision` starts at 1 and goes up by one on every change, including comments.

### Read

`GET` returns the issue with `ETag: "<revision>"`. Send `If-None-Match` with that value to get `304` when nothing changed. Compare ETags weakly: the edge may return `W/"2"` for `"2"`.

### Change

```
PATCH /v1/namespaces/docs/issues/fix-login
If-Match: "1"
{"assignee":null,"state":"closed"}

200   ETag: "2"   X-Indexed: true
```

- Send only the fields to change: `title`, `body`, `state` (`open` or `closed`), `labels` (replaces the whole list), `assignee` (a string, or `null` to clear).
- `If-Match: "<revision>"` makes the change conditional. If the issue has moved on you get `412` (`precondition_failed`): read it again and retry. Without `If-Match` the last write wins.
- `If-Match` accepts `"3"`, `W/"3"` and `3`. `If-Match: *` is not supported (`400`).
- A field set to its current value changes nothing and does not raise `revision`. `{"body": null}` is ignored.
- **Retrying a patch.** Send an `Idempotency-Key` with every patch and re-send the same key on a retry. An issue remembers the keys of its 64 most recent writes; a patch whose key it remembers changes nothing and returns the issue as it is now:

  ```
  PATCH  Idempotency-Key: K1  {"title":"A"}  -> 200 ETag "2"
  PATCH  Idempotency-Key: K2  {"title":"B"}  -> 200 ETag "3"
  PATCH  Idempotency-Key: K1  {"title":"A"}  -> 200 ETag "3"   still "B": the replay changed nothing
  ```

  The response to a replay is the current issue, not a copy of the first response. A key reused with a different body is treated as a replay too: the new body is ignored.

### Comments

```
POST .../issues/fix-login/comments          {"body":"hello"}            -> 201 {"seq":1,"author":"...","body":"hello","created_at":"...","updated_at":"..."}
GET  .../issues/fix-login/comments?after=0&per_page=30                  -> 200 {"items":[...]}
PATCH .../issues/fix-login/comments/1       {"body":"hello, edited"}    -> 200
DELETE .../issues/fix-login/comments/1                                  -> 204
```

- `seq` counts up from 1 within an issue and is never reused.
- `author` is optional on add (up to 128 characters) and defaults to your token's id.
- **Paging:** `after=<last seq you saw>`; `per_page` is 1 to 100, default 30. There is no `Link` header: keep asking until a page comes back with fewer than `per_page` items. Out-of-range or malformed `per_page` and `after` are not rejected here; they are clamped or ignored.
- Adding or removing a comment changes the issue's `comment_count` and `revision`. Editing a comment changes neither, nor the issue's `updated_at`.
- An add retried with the same `Idempotency-Key` returns the same comment, with `201` (not `200`), however late the retry. No duplicate is created.
- `If-Match` is ignored on comment edits. `author` cannot be changed by an edit.

## Lists and freshness

```
GET /v1/namespaces/docs/issues?state=all&per_page=2

200
ETag: "b3b89d28"
Link: <https://issues.ivar.workers.dev/v1/namespaces/docs/issues?state=all&per_page=2&after=WzE3OT...>; rel="next"
{"items":[{"key":"...","namespace":"docs","title":"Third","state":"open","labels":["bug"],"assignee":null,
           "creator":"...","comment_count":0,"created_at":"...","updated_at":"...","revision":1}, ...],
 "counts":{}}
```

| Parameter | Values | Default |
|---|---|---|
| `state` | `open`, `closed`, `all` | `open` |
| `labels` | exactly one label; items must carry it. The name is `labels`, not `label`. No comma lists, no repeats | none |
| `assignee` | exact match, case-sensitive. There is no way to ask for unassigned issues | none |
| `creator` | exact match, case-sensitive | none |
| `since` | ISO 8601 timestamp only (not a Unix number); items whose `updated_at` is at or after it | none |
| `sort` | `created`, `updated` | `created` |
| `direction` | `asc`, `desc` | `desc` |
| `per_page` | 0 to 100 | 30 |
| `after` | the cursor from the `Link` header | none |

- **Paging:** follow the `Link: <...>; rel="next"` URL until there is no `Link` header. Treat the `after` value as opaque.
- **Counts:** `per_page=0` returns no items and `{"counts":{"total":1234}}`. `total` is an estimate of the issues listed in the namespace (all states; filters do not apply). On other requests `counts` is `{}`. For exact or per-state counts, page through the list.
- **Items have no `body`.** Read the issue for that.
- **`ETag` + `If-None-Match`** gives `304` when nothing in the namespace's index has changed. **The `ETag` does not depend on your query** (known problem 3): two different queries of the same namespace return the same `ETag`, so sending one query's `ETag` with another query returns a wrong `304`. Keep one `ETag` per exact URL.
- **Only the parameters in the table are read. Anything else is ignored** (known problem 2), so check the spelling of a filter that seems to have no effect. An unknown `state` value returns an empty list, not an error.
- An out-of-range or malformed `per_page`, `since`, `sort`, `direction` or `after` is `400`.
- A cursor belongs to the query that produced it. Use `after` only with the same filters, sort and direction.
- `X-Read-Token` is not validated: a wrong value still returns `200`, just without the freshness guarantee.

### Seeing your own write in a list

A list is built from an index that the issue updates just after it commits, and list responses are cached for a moment. To be sure a list includes a write you just made:

1. Check the write's `X-Indexed` response header. `true` means the index had the change before the response was sent.
2. Send the write's `X-Read-Token` value as an `X-Read-Token` request header on your next list. That list is computed fresh for you.

If `X-Indexed` was `true` and you send the read token, the list includes that revision. Without the token a list can be a few seconds behind.

### When `X-Indexed` is `false`

The write is durable and a `GET` of the issue returns it, but it is not in lists yet.

- **A body-only patch** always says `false`: lists do not carry bodies, so nothing is sent to the index. This is normal.
- **The index did not answer in time** (about 200 ms). The index never refuses a row, so this is a slow or failed call, not a rejection. The issue sends its row again the next time anything touches it: a `GET` of the issue is enough. It is most likely on the first writes to a new namespace, while its index objects start. In a 5,000-create production run, 1 create returned `false`, and all 5,000 were listed afterwards.

## Namespaces

```
PUT /v1/namespaces/Docs          Idempotency-Key: a
201 {"name":"Docs","state":"active","creator":"...","created_at":"...","updated_at":"...","revision":1}

PATCH /v1/namespaces/docs        {"archived":true}
200 {"name":"Docs","state":"archived","list_max_age_seconds":0,...,"revision":2}
```

- **List freshness is yours to set.** `PATCH /v1/namespaces/{ns}` with `{"list_max_age_seconds": N}` (0 to 300, default 0) lets lists of that namespace be served from cache for up to N seconds, and as long again while a fresh copy is fetched. At 0 every list is revalidated. A higher value makes lists faster and cheaper at the price of that much staleness; a list sent with `X-Read-Token` is always computed fresh. The change takes up to about 60 seconds to apply everywhere. If the service cannot read the namespace's settings, lists are served with a 60-second lifetime until it can.
- A new namespace is usable for issue writes at once from the connection that created it, and within about 5 seconds everywhere.
- **Archiving takes up to about 60 seconds to take full effect.** After that, issue creates, patches and new comments return `409` (`archived`). Reads and lists keep working. Un-archive with `{"archived":false}`.
- `GET /v1/namespaces` lists them with the same paging and `ETag` behaviour as issue lists. The default includes archived namespaces; `state=active` or `state=archived` filters.

## Tokens

A token belongs to one account and carries a scope and a set of actions.

| | Values |
|---|---|
| Scope | `*` (the whole account), `{ns}` (one namespace), or `{ns}/{key}` (one issue). Lower case |
| Actions | `read`, `write`, `admin`, `mint` |
| Lifetime | up to 90 days |

### Your first token

The service operator gives you one of two things:

- **An account token.** It works on every endpoint its scope and actions cover. Start at "Ten-line start".
- **An operator token.** It can do exactly one thing: mint. Every other request returns `403` (`a magic token only mints tokens`). Mint yourself an account token first, and name the account in `acc` (your choice of name, lower case; the account exists once a token for it does):

  ```
  POST /v1/tokens
  Authorization: Bearer <operator token>
  {"acc":"acme","scope":"*","act":["read","write","admin","mint"],"ttl_seconds":86400}

  201 {"token":"...","tid":"<token id>","acc":"acme","scope":"*","act":["read","write","admin","mint"],"exp":1796580793}
  ```

  Without `acc` an operator token gets `400`. Accounts are isolated: a token for one account sees `404` for another's namespaces.

### Narrower tokens

With the `mint` action and scope `*` you can make narrower tokens, for example a read-only token for one issue. Do not send `acc` (a non-operator token that sends it gets `403`):

```
POST /v1/tokens
{"scope":"docs/fix-login","act":["read"],"ttl_seconds":3600}

201 {"token":"...","tid":"<token id>","acc":"docs","scope":"docs/fix-login","act":["read"],"exp":1796494393}
```

- A minted token can never do more than the token that minted it: same account, scope inside the parent's scope, actions a subset, expiry no later. Asking for more is `403`. "Expiry no later" means `ttl_seconds` must fit in the parent's *remaining* life.
- **Only a scope-`*` token can mint** (known problem 4). A token scoped to a namespace or an issue gets `403` even for a strict subset.
- Minting does not need the namespace or issue to exist.
- Keep the `tid` and `exp` from the response: you need both to revoke that token.

Revoke (needs `admin` on scope `*`):

```
POST /v1/tokens/revoke   {"tid":"<token id>","exp":1796494393}     one token
POST /v1/tokens/revoke   {"before":1796490000}                      every token issued before this Unix time
```

```
200 {"revoked_before":0,"revoked":2}
```

`revoked` is the number of single-token revocations the account now holds, not the number this call revoked.

- **Revocation takes up to about 60 seconds to reach every part of the service, and is uneven until then** (known problem 5): during that minute the revoked token can be refused (`401 token_revoked`) on one request and accepted on the next. Treat a token as dead 60 seconds after the revoke call, not at the first `401`.
- **Tokens minted from a revoked token keep working.** Revoke each one, or use `before`.
- A `tid` that does not exist, or an `exp` that does not match, still returns `200`. The response does not tell you whether a real token was revoked.
- If you send both forms in one body, only `tid` and `exp` are used.

## Status codes

| Status | `error.code` | Meaning | What to do |
|---|---|---|---|
| 200, 201, 204 | | Success. `201` created; an idempotent replay of a create returns `200`, of a comment add `201` | |
| 304 | | Unchanged since the `ETag` you sent | Use your copy |
| 400 | `invalid_request` | Bad body, header or parameter; missing `Idempotency-Key` on a create | Fix the request |
| 400 | `invalid_name` | A name has a character outside `A-Z a-z 0-9 . _ -` or is too long | Fix the name |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | No `Authorization: Bearer` header, or the token is not accepted. Carries `WWW-Authenticate` | Get a new token |
| 403 | `forbidden` | The token's scope or actions do not cover this. Carries `WWW-Authenticate` with `insufficient_scope` | Use a token that does |
| 404 | `not_found` | No such issue, namespace, comment or endpoint. Also returned for a wrong method on a real path | |
| 409 | `conflict` | The key exists and was created with a different `Idempotency-Key` | `GET` it; it is already there |
| 409 | `archived` | The namespace is archived | |
| 412 | `precondition_failed` | `If-Match` did not match the current revision | Read again, then retry |
| 503 | `unavailable`, `list_unavailable`, `revocations_unavailable` | A part of the service did not answer in time | Retry with backoff. Safe with an `Idempotency-Key` |

## Limits

| | |
|---|---|
| Namespace name | 64 characters |
| Issue key | 128 characters |
| `Idempotency-Key` | 128 characters |
| Title | 256 characters |
| Body, comment body | 1,048,576 characters |
| Labels | 20 per issue, 64 characters each |
| `assignee`, `creator`, `author` | 128 characters |
| `per_page` | 100 |

All lengths are UTF-16 code units. Bodies are accepted whatever the `Content-Type`.

There is no request rate limit today.

**Latency**, measured on 2026-12-05 over 731 requests from one customer:

| | Inside the service, median | At a US client opening a new connection per request, median |
|---|---|---|
| Read one issue | 15 ms | 137 ms |
| List | 30 ms | 144 ms |
| Patch | 66 ms | 180 ms |
| Create an issue | 225 ms | 343 ms |

A create waits up to about 200 ms for the list index to confirm, which is most of its time. Reuse connections: the difference between the columns is mostly connection setup.

## Notes for an agent using this API

- Derive issue keys from something stable in your task (a ticket id, a slug) so that re-running your work addresses the same issues instead of creating duplicates.
- Use a fresh UUID as `Idempotency-Key` for each logical write and reuse it on every retry of that write.
- A `409 conflict` on create means the issue already exists: read it and continue. It is not a failure of your run.
- To change an issue based on what it currently says, read it, then `PATCH` with `If-Match` set to its `ETag`, and on `412` start again from the read. Retry a failed or timed-out patch with the same `Idempotency-Key`.
- After creating issues and before listing them, pass the last write's `X-Read-Token`. If a create returned `X-Indexed: false`, `GET` that issue once before trusting a list to be complete.
- For a quick size of a namespace, use `per_page=0`: it returns an estimated total. For an exact count, page through the list.
- Search is exact-match filters only: `state`, `labels` (one), `assignee`, `creator`, `since`. There is no text search. If a filter returns everything, check its spelling: unknown parameters are ignored.
- Keep a list `ETag` per exact URL, never per namespace.

## About this repository

This is the service's source: Cloudflare Workers and Durable Objects, in TypeScript. The design is in [`spec.md`](spec.md), the build log with every production measurement is in [`notebook/`](notebook/), and open problems are in the [issues](https://github.com/ivarvong/issues/issues).
