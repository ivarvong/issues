# Issues API: everything a client needs

An issue tracker over HTTPS and JSON. You get a token for one account; inside it you create namespaces, and inside a namespace you create issues with comments.

- **Base URL:** `https://issues.ivar.workers.dev`
- **Auth:** `Authorization: Bearer <token>` on every request (RFC 6750). That header is the only place a credential is accepted: not a query parameter, not a body field, not a cookie, not any other header.
- **Bodies:** JSON, `Content-Type: application/json`. Timestamps are ISO 8601 UTC.
- **Errors:** `{"error":{"code":"...","message":"..."}}` with a 4xx or 5xx status.

Every example below was captured from the production service on 2026-12-05.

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
3. **Names** (namespace, issue key) use only `A-Z a-z 0-9 . _ -`. Namespaces are at most 64 characters, keys at most 128. Names are **case-insensitive**: `Fix-Login` and `fix-login` are the same issue, and the casing given at create is what is displayed.
4. **Nothing is deleted.** Issues are closed, namespaces are archived. Only comments can be removed.
5. **Reads of one issue are always current.** Lists are derived and can trail a write briefly (see "Lists and freshness").
6. **Retry on `503` and on a timeout**, with backoff. Writes are idempotent when you send an `Idempotency-Key` (creates require it; patches and comments accept it and you should send one).

## Endpoints

| Method and path | Needs | Does |
|---|---|---|
| `PUT /v1/namespaces/{ns}` | `admin` | Create a namespace. `Idempotency-Key` required. No body. `201`, or `200` on replay |
| `GET /v1/namespaces/{ns}` | `read` | Read a namespace |
| `PATCH /v1/namespaces/{ns}` | `admin` | `{"archived": true}` or `false` |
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
| `POST /v1/tokens` | `mint` | Mint a narrower token from yours |
| `POST /v1/tokens/revoke` | `admin`, scope `*` | Revoke tokens |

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
| `creator` | optional string up to 128 characters. Defaults to your token's id |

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
- Send an `Idempotency-Key` so a retried patch is applied once.

### Comments

```
POST .../issues/fix-login/comments          {"body":"hello"}            -> 201 {"seq":1,"author":"...","body":"hello","created_at":"...","updated_at":"..."}
GET  .../issues/fix-login/comments?after=0&per_page=30                  -> 200 {"items":[...]}
PATCH .../issues/fix-login/comments/1       {"body":"hello, edited"}    -> 200
DELETE .../issues/fix-login/comments/1                                  -> 204
```

- `seq` counts up from 1 within an issue and is never reused.
- `author` is optional on add (up to 128 characters) and defaults to your token's id.
- Page with `after=<last seq you saw>`; `per_page` is 1 to 100, default 30.
- Adding or removing a comment changes the issue's `comment_count` and `revision`.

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
| `labels` | one label; items must carry it | none |
| `assignee` | exact match | none |
| `creator` | exact match | none |
| `since` | ISO timestamp; items updated at or after it | none |
| `sort` | `created`, `updated` | `created` |
| `direction` | `asc`, `desc` | `desc` |
| `per_page` | 0 to 100 | 30 |
| `after` | the cursor from the `Link` header | none |

- **Paging:** follow the `Link: <...>; rel="next"` URL until there is no `Link` header. Treat the `after` value as opaque.
- **Counts:** `per_page=0` returns no items and `{"counts":{"total":1234}}`. `total` is an estimate of the issues listed in the namespace (all states; filters do not apply). On other requests `counts` is `{}`. For exact or per-state counts, page through the list.
- **Items have no `body`.** Read the issue for that.
- **`ETag` + `If-None-Match`** gives `304` when the list has not changed.
- An out-of-range or malformed parameter is `400`.

### Seeing your own write in a list

A list is built from an index that the issue updates just after it commits, and list responses are cached for a moment. To be sure a list includes a write you just made:

1. Check the write's `X-Indexed` response header. `true` means the index had the change before the response was sent.
2. Send the write's `X-Read-Token` value as an `X-Read-Token` request header on your next list. That list is computed fresh for you.

If `X-Indexed` was `true` and you send the read token, the list includes that revision. Without the token a list can be a few seconds behind.

### When `X-Indexed` is `false`

The write is durable and a `GET` of the issue returns it, but it is not in lists yet.

- **A body-only patch** always says `false`: lists do not carry bodies, so nothing is sent to the index. This is normal.
- **Under a burst**, the index can refuse new rows for a moment. This starts at roughly 160 creates per second into a new namespace; capacity then grows on its own. An issue that was refused stays out of lists until it is written again, so if a create returns `X-Indexed: false`, send a `PATCH` of any listed field a little later and check that `X-Indexed` is `true`. Re-sending its current `title` is enough: it changes nothing and does not bump the revision, but it does put the issue in the index.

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
- `GET /v1/namespaces` lists them with the same paging and `ETag` behaviour as issue lists.

## Tokens

A token belongs to one account and carries a scope and a set of actions.

| | Values |
|---|---|
| Scope | `*` (the whole account), `{ns}` (one namespace), or `{ns}/{key}` (one issue). Lower case |
| Actions | `read`, `write`, `admin`, `mint` |
| Lifetime | up to 90 days |

Your first token comes from the service operator. With the `mint` action you can make narrower ones, for example a read-only token for one issue:

```
POST /v1/tokens
{"scope":"docs/fix-login","act":["read"],"ttl_seconds":3600}

201 {"token":"...","tid":"<token id>","acc":"docs","scope":"docs/fix-login","act":["read"],"exp":1796494393}
```

- A minted token can never do more than the token that minted it: same account, scope inside the parent's scope, actions a subset, expiry no later. Asking for more is `403`.
- Minting does not need the namespace or issue to exist.
- Keep the `tid` and `exp` from the response: you need both to revoke that token.

Revoke (needs `admin` on scope `*`):

```
POST /v1/tokens/revoke   {"tid":"<token id>","exp":1796494393}     one token
POST /v1/tokens/revoke   {"before":1796490000}                      every token issued before this Unix time
```

**Revocation takes up to about 60 seconds to reach every part of the service.**

## Status codes

| Status | `error.code` | Meaning | What to do |
|---|---|---|---|
| 200, 201, 204 | | Success. `201` created, `200` also for an idempotent replay | |
| 304 | | Unchanged since the `ETag` you sent | Use your copy |
| 400 | `invalid_request` | Bad body, header or parameter; missing `Idempotency-Key` on a create | Fix the request |
| 400 | `invalid_name` | A name has a character outside `A-Z a-z 0-9 . _ -` or is too long | Fix the name |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | No `Authorization: Bearer` header, or the token is not accepted. Carries `WWW-Authenticate` | Get a new token |
| 403 | `forbidden` | The token's scope or actions do not cover this. Carries `WWW-Authenticate` with `insufficient_scope` | Use a token that does |
| 404 | `not_found` | No such issue, namespace, comment or endpoint | |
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

There is no request rate limit today. Typical latency from the US east coast: reads 30 to 110 ms, writes 50 to 300 ms.

## Notes for an agent using this API

- Derive issue keys from something stable in your task (a ticket id, a slug) so that re-running your work addresses the same issues instead of creating duplicates.
- Use a fresh UUID as `Idempotency-Key` for each logical write and reuse it on every retry of that write.
- A `409 conflict` on create means the issue already exists: read it and continue. It is not a failure of your run.
- To change an issue based on what it currently says, read it, then `PATCH` with `If-Match` set to its `ETag`, and on `412` start again from the read.
- After creating issues and before listing them, pass the last write's `X-Read-Token`. If a create returned `X-Indexed: false`, re-send its `title` in a `PATCH` and check the header again before trusting a list to be complete.
- For a quick size of a namespace, use `per_page=0`: it returns an estimated total. For an exact count, page through the list.
- Search is exact-match filters only: `state`, one label, `assignee`, `creator`, `since`. There is no text search.
