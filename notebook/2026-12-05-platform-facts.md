# Platform facts for the issues Worker (verified 2026-12-05)

Every claim cites the page it came from. I read each page in full as raw markdown (`<url>index.md`), not as a summary. **VERIFIED-LOCAL** means I checked it by running a command (dry-runs only; nothing was deployed). **UNVERIFIED** means no source settles it.

## 0. Read this first: `cf` does not read `wrangler.jsonc`

- `cf dev`, `cf build` and `cf deploy` read **`cloudflare.config.ts`** (TypeScript, `import … from "cf/config"`). They do not read `wrangler.jsonc` or `wrangler.toml`. https://developers.cloudflare.com/cf/wrangler/#run-project-commands-only-after-you-migrate
- VERIFIED-LOCAL: `cf deploy --dry-run` on a project that has only a `wrangler.jsonc` fails with `cloudflare.config.ts is required when --experimental-new-config is enabled.`
- So the spec's "write wrangler.jsonc" conflicts with "use `cf` for every Cloudflare operation". The sibling project ephem uses `cloudflare.config.ts` (`~/code/ephem/packages/worker/cloudflare.config.ts`). I recommend the same here. `cf migrate [path]` converts a wrangler file.
- VERIFIED-LOCAL: I ran `cf migrate` on a scratch `wrangler.jsonc` with our shapes. It produced the config below, and `cf deploy --dry-run` and `cf workers versions create --dry-run` both passed with cf 1.0.0-beta.14 and rc.7. The project's `package.json` needs `"type": "module"`. Without it, loading the config fails with `Cannot use import statement outside a module`.

```ts
import { bindings, defineConfig, exports, triggers } from "cf/config";
export default defineConfig({
  worker: {
    name: "issues",
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 1 } },
    // cache: { enabled: false, crossVersionCache: false },   // optional top-level default
    env: {
      ISSUE: bindings.durableObject({ worker: "issues", exportName: "IssueDO" }),
      // TOKEN_KEY_<kid>: bindings.secret(), MAGIC_TOKEN_HASHES: bindings.secret(),
    },
    exports: {
      default:   exports.worker({ cache: { enabled: false } }),
      ListEntry: exports.worker({ cache: { enabled: true } }),
      ConfigEntry: exports.worker({ cache: { enabled: true } }),
      IssueDO:   exports.durableObject({ storage: "sqlite" }),
      // ...IndexShard, NamespaceDO, AccountConfigDO likewise
    },
    // triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  },
});
```
The keys `cache.crossVersionCache`, `exports.worker({cache})`, `exports.durableObject({storage})`, `observability.traces.headSamplingRate`, `bindings.secret()` and `triggers.scheduled({schedule})` come from https://developers.cloudflare.com/cf/projects/cloudflare-config/. Its builders compile to the same JSON as the wrangler `exports` map. VERIFIED-LOCAL: `.cloudflare/output/v1/workers/default/worker.config.json` contains `"exports":{"default":{"type":"worker","cache":{"enabled":false}},"ListEntry":{"type":"worker","cache":{"enabled":true}},"IssueDO":{"type":"durable-object","storage":"sqlite"}}`.

UNVERIFIED: whether `cloudflare.config.ts` has a `code_update_strategy` equivalent. It is not in the reference page.

## 1. Workers Cache

**Config (Wrangler JSON form, for reference).** Source: https://developers.cloudflare.com/workers/cache/configuration/
- Top level: `"cache": { "enabled": true, "cross_version_cache": false }`. `enabled` is required and `cross_version_cache` is optional. Any other field is reserved. Requires **Wrangler ≥ 4.69.0**.
- Per entrypoint (**Wrangler ≥ 4.107.0**): use `"exports": { "<Name>": { "type": "worker", "cache": { "enabled": <bool> } } }`. `"default"` means the default export. Entrypoints you do not list inherit the top-level value. You can enable caching on one entrypoint without a top-level `cache` block.
  ```jsonc
  "exports": {
    "default":   { "type": "worker", "cache": { "enabled": false } },
    "ListEntry": { "type": "worker", "cache": { "enabled": true } }
  }
  ```
- VERIFIED-LOCAL against `wrangler@4.171.0` `config-schema.json`: `WorkerEntrypointExport` = `{type:"worker", cache?:{enabled:boolean}}` with `additionalProperties:false`. `CacheOptions` = `{enabled, cross_version_cache?}`. The same `exports` map also holds `{type:"durable-object", storage:"sqlite"}` entries. Durable Object exports are mutually exclusive with `migrations`.
- Disable caching on the gateway in `exports`. Do not return `no-store` from it: a cached entrypoint still pays the tiered lookup on every request. https://developers.cloudflare.com/workers/cache/examples/
- `cross_version_cache` (≥ 4.107.0): by default the Worker version is part of the cache key, so each deploy starts cold. During a gradual deploy, each version keeps its own cache. https://developers.cloudflare.com/workers/cache/cache-keys/#invalidating-cache-across-deployments

**Calling a cached entrypoint.** Sources: https://developers.cloudflare.com/workers/cache/, /cache-keys/, /examples/
- Only `fetch()` goes through the cache. `ctx.exports.ListEntry.fetch(request)` is cached. RPC methods such as `ctx.exports.X.someMethod()` **bypass** the cache. Only `GET` and `HEAD` are cached, and they share one entry.
- Code shape from the docs: `return ctx.exports.CachedCounter.fetch(request);` and `ctx.exports.Backend.fetch(request, { cf: { cacheKey: url.pathname + url.search } })`.
- **Cache key** = target entrypoint + **path and query string** + Worker version (by default) + caller `ctx.props` + some anti-poisoning headers (`x-http-method-override`, `x-forwarded-host`, `forwarded`, `Cloudflare-Workers-Version-Key`, and others).
  - The query string **is** part of the key, and parameter order matters. The spec's "no query string" rule is a design choice, not a platform requirement.
  - The host is **not** part of the key, so `http://internal/list/...` works as a placeholder.
  - Headers are not part of the key unless the response sets `Vary`.
- The caller can override the path component with `cf.cacheKey`, or supply the policy with `cf.cacheControl`. Both work only within the same account.
- `cache: "no-store"` in the fetch options bypasses the callee's cache for that one call.
- An **`Authorization` header on the forwarded request forces BYPASS** unless the response has `public`, `must-revalidate` or `s-maxage`. The examples strip it before forwarding. The spec's "no Authorization header" rule matches. `Set-Cookie` on the response also bypasses.
- `ctx.exports` needs the `enable_ctx_exports` compatibility flag, which is on by default from compatibility date 2025-11-17. https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- ephem reads `cf-cache-status` from loopback responses in production. See `~/code/ephem/packages/worker/src/blocks.ts:164` and `loopback.ts:57` (`get("Api").fetch(new Request("https://api.internal"+pq, init), { cf: { cacheKey } })`). That is evidence that `cache.status` can be read from `res.headers.get("cf-cache-status")`.

**Request collapsing.** Source: https://developers.cloudflare.com/workers/cache/#request-collapsing
- Collapsing is per cache key and per data center: concurrent misses produce one Worker run, and waiting requests share the in-flight stream. It does not apply to uncacheable responses (`BYPASS`, `DYNAMIC`).
- The cache is tiered by default (lower and upper tier), so the upper tier consolidates misses further.
- UNVERIFIED: whether concurrent **inline revalidations** of an expired entry collapse. This matters for the `k <= 8` list policy `max-age=0, stale-if-error=60`, where every request revalidates inline (`EXPIRED`/`REVALIDATED`). The docs describe collapsing only for "not yet cached". Measure it with a burst test, as ephem's `cache-probe.py --mode burst` does.

**Cache-Control.** Source: https://developers.cloudflare.com/workers/cache/configuration/#cache-control-semantics
- Behavior follows RFC 9111. `max-age` sets freshness.
- `stale-while-revalidate=N` serves stale (`UPDATING`) and refreshes in the background.
- `stale-if-error=N` serves the last good entry (`STALE`) when a refresh throws, times out or returns 5xx.
- If `stale-if-error` is **not** set, the default is to serve stale on error **indefinitely**. Set it explicitly (the spec does).
- **`s-maxage`, `must-revalidate` and `proxy-revalidate` disable both SWR and SIE.** The spec already forbids them.
- Precedence: `cloudflare-cdn-cache-control` > `cdn-cache-control` > `Cache-Control`.
- A response with **no** Cache-Control is still cached heuristically (200 for 2 h, 404 for 3 min). Set `no-store` explicitly on anything that must not be cached, such as error responses from ListEntry and ConfigEntry. ephem was bitten by this: a 404 was cached for 3 minutes (`~/code/ephem/docs/telemetry_and_profiling.md`, Gotchas).
- `no-cache` stores the response but revalidates every time. A `206` from the Worker is never stored, and neither are 520–526.
- UNVERIFIED: `immutable` has no documented special handling. It is harmless, and `max-age=31536000` does the work.

**Cache-Tag and purge.** Sources: https://developers.cloudflare.com/workers/cache/purge/, /configuration/#cache-tag
- Response header `Cache-Tag: a,b,c`. Tags are printable ASCII (0x21–0x7E), at most 1024 characters each and at most 1000 per response, and matching is case-insensitive. Invalid tags are **silently dropped**. The header is stripped before the response reaches clients.
- Purge from code: `await ctx.cache.purge({ tags: [...] })`, or `import { cache } from "cloudflare:workers"; await cache.purge({...})`.
  - Options are `tags`, `pathPrefixes`, or `purgeEverything: true` (exclusive). `ctx.cache.invalidate({...})` marks entries stale instead, so they revalidate and a `304` keeps the body.
  - The result is `{ success, errors: [{code, message}] }`. Propagation uses Instant Purge.
  - Rate limits are always the Free tier, which matters if each write purges.
- **Purge is scoped to the entrypoint that calls it.** A purge from the gateway does **not** purge `ListEntry`'s tags. To purge list tags, the call must run inside `ListEntry`. For example, the gateway can send a non-GET request to `ListEntry` (POST is never cached, so the entrypoint runs) and the handler calls `this.ctx.cache.purge(...)`. That `this.ctx.cache` exists on `WorkerEntrypoint` is an UNVERIFIED inference; the docs show `ctx.cache` in handlers and the import form.
- Zone purges, the dashboard and the API do not affect Workers Caching. The docs name no REST purge endpoint.

**Local dev and tests.** Source: https://developers.cloudflare.com/workers/cache/limitations/#local-tests
- "Local Vitest tests do not exercise Workers Caching." Test caching on a Preview, which has its own cache, or on a deployed test Worker.
- UNVERIFIED: whether `cf dev`/`wrangler dev` simulates it. No page says it does, so assume not.

**Other.** Cached responses are limited to Free-plan size at launch. Durable Object invocations are never cached directly; wrap them behind a cached entrypoint. Every request is billed when caching is on (including loopback calls), but CPU is billed only on misses. https://developers.cloudflare.com/workers/cache/limitations/, https://developers.cloudflare.com/workers/cache/#pricing

## 2. Tracing

**Config.** Sources: https://developers.cloudflare.com/workers/observability/traces/ and the config-schema.json in wrangler 4.171.0.
- Wrangler: `"observability": { "traces": { "enabled": true, "head_sampling_rate": 1 } }`. In cf config: `observability: { traces: { enabled: true, headSamplingRate: 1 } }`.
- The default rate is `1`. Sampling is head-based. `persist: false` and `destinations` are also accepted.
- `observability.enabled = true` alone enables **logs only**. Traces need `traces.enabled`, or the `enable_workers_observability_tracing` compatibility flag. https://developers.cloudflare.com/workers/configuration/compatibility-flags/
- Retention is 7 days. **From 2026-12-01, stored traces count toward billable Observability usage**, which matters for full sampling.

**Automatic spans.**
- Unified traces across service-binding and DO subrequests: https://developers.cloudflare.com/changelog/post/2026-05-07-automatic-tracing-across-do-and-worker-subrequests/
- JS RPC session, call and invocation spans, on by default once traces are enabled: https://developers.cloudflare.com/changelog/post/2026-09-17-javascript-rpc-session-spans/
- RPC call spans carry `jsrpc.method`, `jsrpc.operation` (`call`/`getProperty`), `jsrpc.target_kind` and `jsrpc.caller_span_id`.
- Root spans carry `cloudflare.entrypoint`, `cloudflare.outcome`, `cloudflare.cpu_time_ms`, `cloudflare.wall_time_ms`, `cloudflare.ray_id`, `cloudflare.handler_type` and `cloudflare.execution_model`.
- Every span carries `cloudflare.script_version.id`.
- DO SQL spans are `durable_object_storage_exec` and `durable_object_storage_kv_*`.
- Source: https://developers.cloudflare.com/workers/observability/traces/spans-and-attributes/

**DO instance ID.** Root and child spans of DO invocations carry `cloudflare.durable_object.id`. Logs carry `$workers.durableObjectId`. https://developers.cloudflare.com/changelog/post/2026-07-24-durable-object-instance-observability/

**Custom span API.** Source: https://developers.cloudflare.com/workers/observability/traces/custom-spans/
- `import { tracing } from "cloudflare:workers"` and `ctx.tracing` are identical.
- `tracing.enterSpan(name, (span, ...args) => T, ...args)` ends automatically.
- `tracing.startActiveSpan(name, cb)` must be ended manually and is active only during the callback.
- `tracing.startSpan(name)` is never active and must be ended manually.
- **Root span:** `tracing.getActiveSpan()` returns the invocation's root span when no custom span is active. Use `tracing.getActiveSpan()?.setAttributes({ op: "issue.get", "touch.shard": 0 })`. `updateName()` renames the root span as well.
- `Span` methods:
  - `setAttribute(k, string|number|boolean)` and `setAttributes(record)` are chainable, and `undefined` is ignored.
  - `recordException(err)`.
  - `setStatus({ code: "unset"|"ok"|"error", message? })` takes **lowercase codes in an object**; anything else throws `TypeError`. ephem shipped 2 minutes of 500s by passing a string.
  - `spanContext()` returns `{traceId, spanId, traceFlags}`. `isTraced` ignores sampling. `end()`.
- Limits: names are truncated to 64 bytes, and each span holds about 64 KB of attributes. Past the limit, `cloudflare.warning.type=span_data_limit_exceeded` is set.
- Span status is **not** queryable in the dashboard.
- Spans opened with `startSpan` and never ended are force-closed with `cloudflare.warning.type=span_not_ended`.

**How attributes appear in queries.**
- VERIFIED-LOCAL with `cf o11y telemetry keys` on ephem's spans: custom attributes are top-level keys under their dotted name, typed by value. Examples: `ephem.block_reads` (number), `ephem.api_cache` (string), `jsonrpc.id` (string).
- Span name is `$metadata.spanName` (ephem also filters on `name`). Event type is `$metadata.type` = `span`, `cf-worker-event` (invocation) or `cf-worker` (log).
- Filter `type` is `string|number|boolean`. Operations are `eq neq gt gte lt lte in not_in includes starts_with regex exists …`. Filters can be nested groups with `kind:"group"` (depth 4) for OR. Calculations are `count uniq sum avg p99 p999 …` with `keyType`. `groupBys` is `[{type, value}]`, and `havings` is also supported. https://developers.cloudflare.com/api/resources/workers/subresources/observability/subresources/telemetry/methods/query/
- Query Builder limits: filters are ANDed and each one is key–operator–value. There is **no arithmetic across keys**. https://developers.cloudflare.com/workers/observability/query-builder/
  - The spec's invariant `touch.issue + touch.ns != 1` cannot be written as a filter. Emit a precomputed attribute, such as `touch.entities`, or compute it client-side.
  - Ratios such as `rows.fetched / rows.returned` need two `sum` calculations, divided client-side.
- Known limitations: tracing is beta, attribute names may change, non-I/O spans read 0 ms, and `$metadata.service` is the reliable Worker-name filter. https://developers.cloudflare.com/workers/observability/traces/known-limitations/

## 3. Remote bindings and local development

Source: https://developers.cloudflare.com/workers/local-development/#remote-bindings
- Remote bindings use `"remote": true` per binding. Code still runs locally, and they are supported by Wrangler, the Vite plugin and `@cloudflare/vitest-plugin`.
- **Durable Object bindings cannot be remote**; they "currently will always run locally". Wrangler ignores `remote: true` on them.
- There are two documented patterns:
  1. Local DOs that use other remote bindings.
  2. Deploy a Worker that hosts the DOs and point a local **remote service binding** at it, so the deployed Worker acts as a proxy to the production DOs.
- Remote operations hit real data and incur real billing.
- `wrangler dev --remote` (legacy) runs the code on Cloudflare with all bindings remote.
- UNVERIFIED: whether `cloudflare.config.ts` bindings accept a `remote` option. It is not in the reference page.
- Practical answer: to develop against production DOs, use pattern 2, or deploy a version at 0% and pin requests to it with `Cloudflare-Workers-Version-Overrides`, as ephem's deploy does (`~/code/ephem/docs/telemetry_and_profiling.md`, "Why pinning is trustworthy").

## 4. Durable Objects limits and version skew

**Limits.** Source: https://developers.cloudflare.com/durable-objects/platform/limits/
- SQLite-backed DOs: **maximum string, BLOB or table row size is 8 MB**. KV API key plus value is at most 8 MB combined.
- Maximum SQL statement length is 100 KB, and a query takes at most 100 bound parameters. Tables have at most 100 columns.
- Each object has 10 GB of storage on Paid. An object has a soft limit of 1,000 requests per second.
- A 1 MB body limit is therefore well inside the platform limit. Pass bodies as **bound parameters**, never inlined: the 100 KB limit applies to the statement text.

**Version skew.**
- Sources: https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/, https://developers.cloudflare.com/durable-objects/platform/known-issues/#code-updates, https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/
- A DO does **not** always run the latest version. Only one version of each DO runs at a time.
- In a gradual deployment, each DO is assigned a version by percentage and keeps it for that deployment. Raising a version's share never moves a DO back.
- Code rolls out eventually consistently: "A request can reach the latest version of your Worker, which then calls a unique Durable Object running a previous version of your code."
- The default `code_update_strategy` is `deferred` with a 300 s `max_delay` (maximum 86400). An active DO keeps its old code until it hibernates or the delay passes.
- `immediate`, or `--durable-objects-code-update-mode immediate`, forces the update. Wrangler config: `"durable_objects": { "code_update_strategy": { "mode": "deferred", "max_delay": 60 } }`.
- Guidance: keep Worker↔DO RPC **forward and backward compatible**, since gradual deploys make skew more likely.
- **Declarative DO `exports`:** gradual deployments are **not supported with `exports` lifecycle changes**, and **`wrangler versions upload` "fails fast" if the config contains `exports` entries**. Rollbacks cannot cross a lifecycle change. https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/#constraints-and-limitations
  - UNVERIFIED: whether the fail-fast applies when there is **no pending lifecycle change**. Our `cf workers versions create --dry-run` passed, but a dry run does not reach the server.
  - ephem-load, which has DO exports, is deployed whole with `cf deploy`, never gradually.
  - Plan on `cf deploy` for any deploy that adds, renames or deletes a DO class.

## 5. The `cf` CLI

- **Version note:** the global `cf` is 1.0.0-beta.14, but npm `cf@latest` is **1.0.0-rc.7**, and ephem pins `cf ^1.0.0-beta.25` (it has rc.7 locally). Inside a project with a local `cf`, the global binary ran the local version (`cf --version` printed rc.7). Some commands differ between the two (below). Pin `cf` as a devDependency.
- Commands found with `cf cli search`, then `--help`:
  - **Deploy:** `cf deploy [--dry-run] [--message M] [--tag T] [--secrets-file F]`. It reads `cloudflare.config.ts` (section 0) and builds to `.cloudflare/output/v1/`.
  - **Upload a version without deploying:** `cf workers versions create [--message M] [--preview-alias A]`.
  - **Gradual or percentage deploy:** `cf workers deployments create --worker W --versions '[{"version_id":"…","percentage":10},{"version_id":"…","percentage":90}]'`, or `--body '{"strategy":"percentage","versions":[…],"annotations":{"workers/message":"…"}}'`. In rc.7 it also has `--durable-objects-code-update-mode` and `--durable-objects-code-update-max-delay`. List deployments with `cf workers deployments list --worker W --per-page 1`.
  - **Secret:** `cf workers secrets update <NAME> --worker W --text <value> [--type secret_text]`. This creates a new version, and the value appears in argv.
    - For several secrets, or to keep values out of argv: in rc.7 use `cf workers secrets bulk-edit --worker W --secrets @file.json`, where the file is `{"NAME":{"type":"secret_text","text":"…"}}` and `null` deletes. beta.14 calls it `cf workers secrets bulk` with `--body/--file`.
    - **ephem's `scripts/obs/load-token.sh` calls `cf workers secrets bulk --secrets`, which does not exist in rc.7 ("Unknown command: bulk"). It may be broken.** Flag this to ephem; it was not touched.
    - `cf deploy --secrets-file` uploads secrets with the version.
  - **Local dev:** `cf dev [args forwarded to the dev-server implementation]`. It needs `cloudflare.config.ts`.
  - **Telemetry:** `cf o11y telemetry query --body '<json>'`, `cf o11y telemetry keys --from <ms> --to <ms> --filters '<json>' --limit N`, and `cf o11y telemetry live-tail`.
  - **Docs:** `cf docs search "<q>"` (rc.7 only).
  - **Migrate:** `cf migrate [--dry-run] [--no-install]`.
- **Working telemetry command lines.** From ephem's `docs/telemetry_and_profiling.md` and `scripts/obs/telemetry.py`; the query below I re-ran today against ephem.
  ```sh
  NOW=$(($(date +%s)*1000))
  # events: spans for one service with a custom-attribute filter
  cf o11y telemetry query --body '{"queryId":"adhoc","timeframe":{"from":'$((NOW-600000))',"to":'$NOW'},
    "view":"events","limit":200,"parameters":{"filters":[
    {"key":"$metadata.service","operation":"eq","type":"string","value":"issues"},
    {"key":"$metadata.type","operation":"eq","type":"string","value":"span"},
    {"key":"touch.shard","operation":"gt","type":"number","value":0}]}}'
  # calculations: count + p99 of a numeric custom attribute, grouped by span name (shape verified 2026-12-05 on ephem)
  cf o11y telemetry query --body '{"queryId":"adhoc","timeframe":{"from":…,"to":…},"view":"calculations","limit":10,
    "parameters":{"filters":[…],"calculations":[{"operator":"count","alias":"n"},
    {"operator":"p99","key":"index_lag_ms","keyType":"number","alias":"p99"}],
    "groupBys":[{"type":"string","value":"$metadata.spanName"}]}}'
  ```
  - Views are `events`, `calculations`, `traces` and `invocations`.
  - Invocation keys include `$workers.cpuTimeMs`, `$workers.wallTimeMs`, `$workers.outcome`, `$workers.scriptVersion.id`, `$workers.entrypoint`, `$workers.event.request.url` and `$metadata.traceId`.
  - At most 1000 rows per query; split the window to read more (ephem `events_all`).
- Gotchas from ephem:
  - Timeframe bounds must be **integers**, or the query is rejected.
  - **`--parameters-filters` flags are rejected; use `--body`.**
  - The API returns 429 `[971]` and transient 500 `[10500]`, so retry and cap concurrency at about 6.
  - `$metadata.id` is not unique; dedupe on the whole `$metadata` object.
  - Ingest lags 10–30 s for traces and a few minutes for complete counts.

## 6. Package versions (npm registry, 2026-12-05)

| Package | Latest | Note |
| --- | --- | --- |
| `wrangler` | **4.171.0** | ≥ 4.107.0 is needed for per-entrypoint cache and `cross_version_cache` |
| `cf` | **1.0.0-rc.7** | global is beta.14 |
| `@cloudflare/vitest-plugin` | **1.10.3** | peer `vitest ^4.1.0 \|\| ^5.0.0`; Vitest 5 needs ≥ 1.4.0 |
| `@cloudflare/vitest-pool-workers` | 0.23.0 | **deprecated**: "renamed to @cloudflare/vitest-plugin"; peer vitest ^4.1.0 only |
| `vitest` | **5.1.2** | |
| `oxlint` | **1.96.0** | |
| `@cloudflare/workers-types` | 5.20261203.1 | v5 has latest types only; the dated entrypoints were removed |
| `typescript` | 7.0.2 | not asked for; noted because it was released today |

- Vitest setup:
  ```ts
  import { cloudflareTest } from "@cloudflare/vitest-plugin";
  plugins: [cloudflareTest({ config: true })]
  ```
  - `config: true` loads `cloudflare.config.ts`. Use `wrangler: { configPath }` for a wrangler file; the two cannot be combined.
  - Types come from `@cloudflare/vitest-plugin/types`.
  - DOs, KV, D1 and R2 are simulated locally.
  - Migration guide for the old package: https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/
  - Sources: https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/, https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/
- Types: Cloudflare recommends `wrangler types` (generates `worker-configuration.d.ts`, typed `ctx.exports`) over `@cloudflare/workers-types`, which stays recommended for libraries. https://developers.cloudflare.com/workers/languages/typescript/
  - In a cf project, `cf deploy` regenerated `.cloudflare/types/index.d.ts` from `cloudflare.config.ts` (VERIFIED-LOCAL dry-run output). UNVERIFIED: whether that file is the intended replacement for `wrangler types`.

## Spec deltas to decide

1. Config file: `cloudflare.config.ts`, not `wrangler.jsonc`, if every operation goes through `cf` (section 0).
2. The test package is `@cloudflare/vitest-plugin`. `vitest-pool-workers` is deprecated and incompatible with Vitest 5.
3. Purging list tags must happen inside `ListEntry`/`ConfigEntry`, because purge is per-entrypoint (section 1).
4. `touch.issue + touch.ns` and the ratio invariants need precomputed attributes or client-side math (section 2).
5. With `max-age=0` on small-pool lists, the "Collapsing" metric depends on whether inline revalidations collapse. This is UNVERIFIED; measure it after deploy.
6. Every ListEntry/ConfigEntry error path must set `Cache-Control: no-store`; otherwise a 404 is cached for 3 minutes by heuristic freshness.
7. Gradual deploys with DO `exports`: expect to use `cf deploy` for lifecycle changes. Whether `versions create` works without lifecycle changes: VERIFIED in production on 2026-12-09 (section 7).

## 7. Versions, gradual deployments and rollback (verified 2026-12-09, cf 1.0.0-rc.7)

Pages read in full as markdown (`Accept: text/markdown`) on 2026-12-09. **VERIFIED-PROD** means observed in production.

- `cf workers versions create` uploads a version without deploying it (`--message`, `--tag`, `--secrets-file`). `cf workers deployments create --worker <name> --strategy percentage --versions '[{"version_id":…,"percentage":…}]'` makes a deployment of one or two versions, with `--durable-objects-code-update-mode immediate|deferred` and `--durable-objects-code-update-max-delay`. `cf workers deployments list --worker <name> --per-page 1` prints the live deployment as JSON on stdout (`result_info:` goes to stderr). There is no `cf` rollback command: a rollback is a deployment of the old version at 100%. VERIFIED-PROD.
- `versions create` works for this Worker (five SQLite Durable Object classes, no pending lifecycle change). VERIFIED-PROD: versions d6f66f63, c36da54a, 68d7d367.
- An override (`Cloudflare-Workers-Version-Overrides: issues="<id>"`, a structured-header dictionary) is applied only if the version is in the current deployment, at any percentage including 0%; a location whose deployment has not arrived ignores it. https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/ . VERIFIED-PROD: at new 0%, pinned requests were answered by the new version 4 to 7 s after the deployment; once, one pinned answer after that came from the old version.
- Version URLs are not generated for Workers that implement a Durable Object. https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/#limitations
- Only one version of each Durable Object runs at a time; in a split deployment each object is assigned a version by the percentages and keeps it until the next deployment; an object is reset only when its version changes; same order and a rising share never move an object back. https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/ . VERIFIED-PROD: at new 0% every `object` event (204 of 204) was the previous build, pinned gateway requests included; at 10%, 19 of 88.
- A version that changes Durable Object class lifecycle cannot be uploaded as a version; no rollback can cross such a change. Same page, and https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings
- A rollback creates a deployment of the chosen version at 100% and removes the other from a split; resources are not changed by it. https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/
- Durable Object code updates default to `deferred` with a 300 s maximum delay; `immediate` resets active objects at once. https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/
- Gradual deployments are limited to the last 100 uploaded versions. https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/#deployments-limit
