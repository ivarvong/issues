# Quickstart

Issues is an issue tracker you use over HTTPS and JSON. There is no web page to click through: you call it with `curl`, a script or a coding agent. This page takes you from a token to tracked issues. The [README](../README.md) is the full reference.

```sh
export TOKEN=...                                # the token you were given
B=https://issues.ivar.workers.dev
H="Authorization: Bearer $TOKEN"
```

Every example below runs as written once those three lines are set. The responses shown are real, with example values.

**From code, send a `User-Agent`.** Requests with a library's default agent (Python's `urllib` sends `Python-urllib/3.x`) are refused by Cloudflare before they reach the service, with a `403` and error code 1010. Any explicit value works, for example `User-Agent: my-tool/1.0`. `curl`, `fetch` and `requests` are not affected.

## 1. What you were given

One bearer token for your account. It can `read`, `write`, `admin` and `mint` on everything in the account (scope `*`).

- **Keep it secret.** It goes in the `Authorization` header and nowhere else: not in a URL, not in a log, not in a repository.
- **It expires.** A token lives at most 90 days. Ask the token itself when (any token can, whatever its actions):

  ```sh
  curl "$B/v1/tokens/self" -H "$H"
  ```
  ```
  200
  {"token_id":"0b0d74fa-bedc-43f3-8d5f-a6db70859a86","account":"acme","scope":"*","actions":["read","write","admin","mint"],
   "issued_at":"2026-12-06T20:20:11.193Z","expires_at":"2027-03-06T20:20:11.000Z","root_issued_at":"2026-12-06T20:20:11.193Z",
   "jurisdiction":null,"location_hint":null,"parent":null,"ancestors":[]}
  ```

  After `expires_at` every request answers `401 token_expired`, and you need a new token from the operator.
- **Do not hand it to CI or to an agent.** Mint a narrower, shorter one for each:

```sh
curl -X POST "$B/v1/tokens" -H "$H" \
     -d '{"scope":"web","actions":["read","write"],"ttl_seconds":86400}'
```
```
201
{"token":"<the new token>","token_id":"e09c37bb-e8d3-457c-91f6-347f095c4306","account":"acme",
 "scope":"web","actions":["read","write"],
 "issued_at":"2026-12-06T20:26:26.431Z","expires_at":"2026-12-07T20:26:26.000Z"}
```

`scope` is `*` (the account), `web` (one namespace) or `web/fix-login` (one issue), in lower case. `actions` is any of `read`, `write`, `admin`, `mint`. `ttl_seconds` is required, 1 to 7,776,000 (90 days).

A minted token never exceeds its parent: a scope inside the parent's, a subset of its actions, and an expiry no later than the parent's. Asking for more is `403`, so a `ttl_seconds` reaching a second or more past your own token's expiry is refused. Less than a second past it is only the rounding to whole seconds: the new token gets your token's `expires_at`, which the answer shows. Save `token_id`: it is how you revoke the token.

```sh
curl -X POST "$B/v1/tokens/revoke" -H "$H" -d '{"token_id":"e09c37bb-e8d3-457c-91f6-347f095c4306"}'
```

The answer is `200` with the account's revocation state: `{"revoked_before":"1970-01-01T00:00:00.000Z","revoked":1}`. Revoking a token also revokes every token minted from it. It is in force everywhere within about 30 seconds. Revoking needs `admin` on scope `*`.

Lost a `token_id`? `curl "$B/v1/tokens" -H "$H"` lists every unexpired token minted in the account, with its `token_id`, `parent`, `scope`, `actions`, expiry and whether it is revoked (needs `admin` on scope `*`; paged with a `Link` header). Find it there and revoke it as above. Tokens minted before the account began recording (`recorded_since` in the answer) are not listed: the token you were given may be one of them. More: [Tokens](../README.md#tokens).

## 2. Make a namespace

A namespace holds issues. Use one per project or repository. Its name is 1 to 64 characters from `A-Z a-z 0-9 . _ -`, and names are case-insensitive.

```sh
curl -X PUT "$B/v1/namespaces/web" -H "$H" -H "Idempotency-Key: namespace-web"
```

The answer is `201` with the namespace: `{"name":"web","state":"active",...,"revision":1}`. Sending the same request again answers `200`.

A new namespace is usable everywhere within about 10 seconds. Until then a request to it may answer `404` "no such namespace": retry. Namespaces are never deleted, only archived ([Namespaces](../README.md#namespaces)).

## 3. Create an issue

Two ways, and both need an `Idempotency-Key` header.

**`PUT` with your own key**, when the issue has a natural name (a slug, a ticket id). The key is 1 to 128 characters from the same alphabet, and it is the issue's identity:

```sh
curl -X PUT "$B/v1/namespaces/web/issues/fix-login" -H "$H" -H "Idempotency-Key: create-fix-login" \
     -d '{"title":"Fix login","labels":["bug","p1"],"assignee":"sam"}'
```
```
201
ETag: "1"
X-Indexed: true
{"key":"fix-login","namespace":"web","title":"Fix login","body":"","state":"open",
 "labels":["bug","p1"],"assignee":"sam","creator":"afac7943-8206-4773-91e1-61637b937a8e","comment_count":0,
 "created_at":"2026-12-06T20:26:25.218Z","updated_at":"2026-12-06T20:26:25.218Z","revision":1}
```

**`POST` for a key made by the server** (a UUID, returned as `key`):

```sh
curl -X POST "$B/v1/namespaces/web/issues" -H "$H" -H "Idempotency-Key: 6f1c2f0e-8a57-4f5e-9d0b-2b1f6a1f0c11" \
     -d '{"title":"Checkout times out on slow networks","body":"Seen on 3G.","labels":["bug"]}'
```

Only `title` is required. `body`, `labels`, `assignee` and `creator` are optional; `assignee` and `creator` are free text, since there is no user directory. There are no sequence numbers.

**Always send `Idempotency-Key`.** Every write accepts it. Use a fresh value (a UUID is ideal) for each logical write, and send the same value again when you retry after a timeout or a `503`. The write then happens once. (Comment edit and remove are idempotent without one, so the key changes nothing there. Minting and revoking a token are the exception: they take no key, and one sent there is a `400`.)

| You send | You get |
|---|---|
| A new key | `201` and the issue |
| The same key and the same body again | `200` and the issue as it is now. Nothing is created |
| The same key with a different body | `422 key_reused`. Nothing is applied |
| `PUT` to an issue that exists, with another key | `409 conflict`. It is already there: `GET` it |
| No `Idempotency-Key` on a create | `400` |

A retried `POST` with the same key returns the same generated issue, not a second one. More: [Retrying](../README.md#retrying-idempotency-key).

## 4. Read, change, comment

```sh
curl "$B/v1/namespaces/web/issues/fix-login" -H "$H"
```

The answer is the issue, with an `ETag` header that is its `revision` in quotes.

`PATCH` changes `title`, `body`, `labels`, `state` (`open` or `closed`) and `assignee` (`null` clears it). Send only the fields to change. `labels` replaces the whole list.

```sh
curl -X PATCH "$B/v1/namespaces/web/issues/fix-login" -H "$H" -H 'If-Match: "1"' \
     -H "Idempotency-Key: $(uuidgen)" -d '{"state":"closed","title":"Fix login redirect","labels":["bug"]}'
```

The answer is `200` with the whole issue as it now is (`"state":"closed"`, `"revision":2`), `ETag: "2"` and `X-Indexed: true`.

`If-Match` makes the change conditional: it applies only if the issue is still at that revision, and otherwise answers `412 precondition_failed` (read again, then retry). Without `If-Match` the last write wins. `Idempotency-Key` is optional on a patch; send it anyway, or a retry is a second change. More: [Conditional changes](../README.md#conditional-changes-if-match).

```sh
curl -X POST "$B/v1/namespaces/web/issues/fix-login/comments" -H "$H" \
     -H "Idempotency-Key: $(uuidgen)" -d '{"body":"Fixed in 4f2a91c."}'
```
```
201
{"seq":1,"author":"afac7943-8206-4773-91e1-61637b937a8e","body":"Fixed in 4f2a91c.",
 "created_at":"2026-12-06T20:26:25.709Z","updated_at":"2026-12-06T20:26:25.709Z"}
```

`GET .../comments` lists them as `{"items":[...]}`. A comment can be edited (`PATCH .../comments/1`, `{"body":"..."}`) and removed (`DELETE .../comments/1`, no body). Both accept `Idempotency-Key` like every write, and both are idempotent without one, so the key changes nothing there: an edit sets the body, and removing a removed comment answers `204` again. Issues cannot be deleted: close them. More: [Comments](../README.md#comments).

## 5. List and filter

```sh
curl -i "$B/v1/namespaces/web/issues?state=all&per_page=1" -H "$H"
```
```
200
ETag: "606a2b97.8299221a"
Link: <https://issues.ivar.workers.dev/v1/namespaces/web/issues?state=all&per_page=1&after=2809dc41.WzE3OTY...>; rel="next"
{"items":[{"key":"fix-login","namespace":"web","title":"Fix login redirect","state":"closed","labels":["bug"],
   "assignee":"sam","creator":"afac7943-8206-4773-91e1-61637b937a8e","comment_count":1,
   "created_at":"2026-12-06T20:26:25.218Z","updated_at":"2026-12-06T20:26:25.709Z","revision":3}],
 "counts":{}}
```

An item is the issue without its `body`.

| Parameter | Values | Default |
|---|---|---|
| `state` | `open`, `closed`, `all` | `open` |
| `labels` | one label | |
| `assignee`, `creator` | exact match | |
| `since` | ISO 8601 time; issues updated at or after it | |
| `sort` | `created`, `updated` | `created` |
| `direction` | `asc`, `desc` | `desc` |
| `per_page` | 0 to 100 | 30 |

- **Pagination:** request the URL in the `Link: <...>; rel="next"` header, as it is, until a response has no `Link` header. Do not build the `after` cursor yourself.
- **Count:** `per_page=0` returns `{"items":[],"counts":{"total":2}}`. `total` is an estimate of all issues in the namespace and ignores filters.
- **A misspelled parameter is a `400`** that lists the known ones. Nothing is silently ignored.
- **Freshness:** a list can trail a write. Each write answers `X-Indexed: true` when the list index already has it, and such a write is in every list requested 10 seconds or more after the write's response (nearly always in the very next one). `X-Indexed: false` means the write is committed and readable with `GET`, and the issue is still sending it to the index by itself.
- `curl "$B/v1/namespaces" -H "$H"` lists your namespaces the same way.

More: [Lists](../README.md#lists), [Seeing your own write](../README.md#seeing-your-own-write-x-indexed).

## 6. Errors

Every error is `{"error":{"code":"...","message":"..."}}`. `code` is stable and for programs. `message` says what to fix.

| Status | `code` | Meaning | Do |
|---|---|---|---|
| 400 | `invalid_request`, `invalid_name` | An unknown or invalid field, parameter, header or name | Read `message`, fix the request |
| 401 | `invalid_token`, `token_expired`, `token_revoked` | The token is missing or not accepted | Get a new token |
| 403 | `forbidden` | The token's scope or actions do not cover this | Use a token that does |
| 404 | `not_found` | No such namespace, issue, comment or path. `message` says which | |
| 409 | `conflict` | The key exists and was created with another `Idempotency-Key` | It exists: `GET` it |
| 409 | `archived` | The namespace is archived and takes no writes | |
| 412 | `precondition_failed` | `If-Match` is not the current revision | `GET`, then retry |
| 422 | `key_reused` | This `Idempotency-Key` was used here with a different body | Use a new key |
| 503 | `unavailable`, `list_unavailable`, `export_unavailable`, `revocations_unavailable` | Part of the service did not answer in time | Wait for `Retry-After` (1 second), then retry with the same `Idempotency-Key` |

An account may send 1,200 reads and 300 writes a minute; past that it gets `429 rate_limited` with `Retry-After: 60`: wait that long, then send the same request again ([Rate limits](../README.md#rate-limits)). A `500` is a bug in the service: please report it. A `503` on a write does not say whether the write happened; the retry with the same key gives the exact answer. Full table: [Errors](../README.md#errors).

## 7. What is promised

- **A `GET` of one issue returns its latest committed revision.** Always, with no delay.
- **Lists:** a write that answered `X-Indexed: true` is in every list requested 10 seconds or more later.
- **Token revocation and namespace archiving** are in force everywhere within about 30 seconds. Until then a request may be accepted on one call and refused on the next.
- **Availability target:** 99.9% of requests answered without a server error while in alpha.
- **No request hangs:** a read is answered within 1 second, a write within 2 and a list within 3.5 (up to 2.5 seconds more on a server that must first load your account's records), or it is a `503`.
- **Your data is yours to take out:** `GET /v1/export` pages through everything the account holds ([Export](../README.md#export)).
- **Reuse connections.** A new connection (TCP and TLS) costs 42 to 47 ms at the median, more than a read itself. Many clients close an idle connection after a few seconds (Node's `fetch` after 4): lengthen keep-alive if you call less often than that.

These hold while the service is healthy. What happens during an outage is in [Reliability](../README.md#reliability) and [Known limits](../README.md#known-limits).

## 8. Limits

| | |
|---|---|
| Namespace name | 64 characters |
| Issue key, `Idempotency-Key` | 128 characters |
| Title | 256 characters |
| Body, comment body | 65,536 characters |
| Labels | 20 per issue, 64 characters each |
| `assignee`, `creator`, comment `author` | 128 characters |
| Request body | 1 MiB (`413` above that) |
| `per_page` | 100 |
| Token lifetime | 90 days |

There is no fixed cap on the number of issues in a namespace or of comments on an issue. Full table: [Limits](../README.md#limits).

## 9. What does not exist

- **No web interface.** The API is the product.
- **No text search.** Lists filter by exact match on `state`, one label, `assignee`, `creator` and `since`.
- **No user directory.** `assignee`, `creator` and `author` are free text that the service does not verify. There is no filter for unassigned issues.
- **No webhooks or notifications.** To follow changes, poll with `sort=updated&direction=asc&since=<last updated_at you saw>`.
- **No delete** for issues or namespaces, no sequence numbers, no cross-namespace list, no attachments, no links between issues.
- **No way to list an account's tokens.** Keep each `token_id` yourself.
- **No browser access:** there are no CORS headers.

## 10. Alpha, and where to report problems

The service is in alpha. Today that means: **stored data is kept across deploys**, and **the shape of the API may still change**, with each change announced on [issue #35](https://github.com/ivarvong/issues/issues/35): subscribe to it.

Report anything wrong, surprising or missing as a [GitHub issue](https://github.com/ivarvong/issues/issues/new). Include the request, the status and the response body. Never include a token.

## For your coding agent

```
Base URL   https://issues.ivar.workers.dev
Auth       Authorization: Bearer $TOKEN            (no other place is accepted)
Bodies     JSON objects. Unknown fields and query parameters are refused with 400.
Errors     {"error":{"code":"...","message":"..."}}  Read `message`: it says what to fix.

1. Create a namespace    PUT   /v1/namespaces/{namespace}                          Idempotency-Key required, no body needed
                         -> 201 (200 on replay)
2. Create an issue       PUT   /v1/namespaces/{namespace}/issues/{key}             Idempotency-Key required
                         POST  /v1/namespaces/{namespace}/issues                   (the server makes the key)
                         {"title":"...","body":"...","labels":["..."],"assignee":"..."}    only title is required
                         -> 201 (200 on replay; 409 conflict: it exists, GET it)
3. Read an issue         GET   /v1/namespaces/{namespace}/issues/{key}
                         -> 200, header ETag: "<revision>"
4. Change an issue       PATCH /v1/namespaces/{namespace}/issues/{key}             Idempotency-Key, If-Match: "<revision>"
                         {"state":"open"|"closed","title":"...","body":"...","labels":["..."],"assignee":"..."|null}
                         -> 200 (412: GET again, then retry)
5. Add a comment         POST  /v1/namespaces/{namespace}/issues/{key}/comments    Idempotency-Key
                         {"body":"..."}
                         -> 201 (200 on replay)
6. List issues           GET   /v1/namespaces/{namespace}/issues?state=all&labels=bug&per_page=100
                         optional parameters: state (open|closed|all, default open), labels (one label), assignee,
                         creator, since (ISO 8601), sort (created|updated), direction (asc|desc), per_page (0 to 100)
                         -> 200 {"items":[...],"counts":{}}; follow the Link rel="next" header until there is none

Comments    PATCH .../comments/{seq} {"body":"..."} -> 200; DELETE .../comments/{seq} -> 204

Retry rule  Every write accepts Idempotency-Key: send one fresh UUID per logical write. Comment edit and
            remove are idempotent without one, so the key changes nothing there. Token mint and revoke take
            no key (400). On a timeout or a 503, wait for Retry-After
            (1 second), back off, and send the same request with the same key. Do not retry 400, 401, 403, 409,
            412 or 422 unchanged. A 404 "no such namespace" in the first 10 seconds after creating it: retry.
Keys        Derive issue keys from something stable in the task, so a re-run addresses the same issues.
Freshness   GET of one issue is always current. A list can trail a write by up to 10 seconds.
```

The full reference is the [README](../README.md); its [For agents](../README.md#for-agents) section has more advice.
