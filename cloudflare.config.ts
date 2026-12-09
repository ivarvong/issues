import { bindings, defineConfig, exports, triggers } from "cf/config";
import { NAMESPACE, RATE } from "./src/core/rate.ts";

// One Worker: an uncached gateway, two cached entrypoints, five SQLite Durable Object classes.
// Deploy with `cf deploy` (never wrangler). Secrets: TOKEN_KEY_k1, MAGIC_TOKEN_HASHES (see .env.example).
// A setting from the environment of `cf deploy`; empty when it is not set.
const setting = (name: string): string => [process.env[name]].join("");

export default defineConfig({
  worker: {
    name: "issues",
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    // Workers Observability only. Full sampling until traffic makes that impractical.
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 1 } },
    // AsyncLocalStorage alone (node:async_hooks): one request's RPC tally, see src/telemetry.ts.
    compatibilityFlags: ["nodejs_als"],
    env: {
      MODE: bindings.text("production"),
      // The id of the Worker version this code was uploaded as: the build id every RPC carries both ways (docs/rpc.md).
      VERSION: bindings.versionMetadata(),
      LIMITS: bindings.text("{}"),
      // Per-account rate limits (src/core/rate.ts, README "Rate limits"): Workers Rate Limiting, counted per location.
      READ_LIMIT: bindings.rateLimit({ namespace: NAMESPACE.read, simple: RATE.read }),
      WRITE_LIMIT: bindings.rateLimit({ namespace: NAMESPACE.write, simple: RATE.write }),
      TIGHT_LIMIT: bindings.rateLimit({ namespace: NAMESPACE.tight, simple: RATE.tight }),
      // Accounts held to the tight allowance (src/settings.ts `tightAccounts`). Empty: none.
      RATE_LIMIT_TIGHT_ACCOUNTS: bindings.text(setting("RATE_LIMIT_TIGHT_ACCOUNTS")),
      // Cache settings (src/settings.ts). Empty means the default in code; set in the environment of `cf deploy`.
      CACHE_NAMESPACE: bindings.text(setting("CACHE_NAMESPACE")),
      CACHE_REVOCATIONS: bindings.text(setting("CACHE_REVOCATIONS")),
      CACHE_LIST: bindings.text(setting("CACHE_LIST")),
      CACHE_FLAGS: bindings.text(setting("CACHE_FLAGS")),
      CACHE_OVERRIDES: bindings.text(setting("CACHE_OVERRIDES")),
      // The hard switch for fault injection (src/settings.ts, docs/chaos.md): FAULT_INJECTION=off injects nothing.
      FAULT_INJECTION: bindings.text(setting("FAULT_INJECTION")),
      MEMO_MS: bindings.text(setting("MEMO_MS")),
      // The ship drill (src/settings.ts): SHIP_DRILL=smoke-fails uploads a version whose smoke fails, to prove rollback.
      SHIP_DRILL: bindings.text(setting("SHIP_DRILL")),
      CACHE_FORGET: bindings.text(setting("CACHE_FORGET")),
      // Stream issues_events -> sink issues_events_sink -> Basin table issues.events in R2 bucket issues-events.
      // Stream issues_reads -> sink issues_reads_sink -> Basin table issues.reads: one row per read through a cache.
      READS: bindings.pipeline({ streamId: "24a34d86fe7f478bb212e1065cff3cb0" }),
      EVENTS: bindings.pipeline({ streamId: "7c6fea3d38c347d892dfe751b718c38c" }),
      // Analytics Engine: one point per gateway request, the source of the SLI (src/requests.ts, bin/q.ts).
      REQUESTS: bindings.analyticsEngineDataset({ name: "issues_requests" }),
      TOKEN_KEY_k1: bindings.secret(),
      MAGIC_TOKEN_HASHES: bindings.secret(),
    },
    exports: {
      // Caching is off on the gateway and on for the two read entrypoints (Workers Cache, which coalesces).
      default: exports.worker({ cache: { enabled: false } }),
      ListEntry: exports.worker({ cache: { enabled: true } }),
      ConfigEntry: exports.worker({ cache: { enabled: true } }),
      IssueDO: exports.durableObject({ storage: "sqlite" }),
      NamespaceDO: exports.durableObject({ storage: "sqlite" }),
      IndexShard: exports.durableObject({ storage: "sqlite" }),
      AccountConfigDO: exports.durableObject({ storage: "sqlite" }),
      // Three objects, flags-0 to flags-2: the replicas of the global feature-flag ruleset (docs/flags.md).
      FlagReplicaDO: exports.durableObject({ storage: "sqlite" }),
    },
    // The canary (src/entry/canary.ts), every 5 minutes on one reused issue: approved by Ivar on 2026-12-07
    // (notebook/2026-12-05-build-log.md). No other cron or alarm ships without his approval.
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
  },
});
