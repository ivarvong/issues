import { bindings, defineConfig, exports, triggers } from "cf/config";
import { RETIRED, deployment } from "./ops/deployment.ts";
import { RATE } from "./src/core/rate.ts";

// One Worker: an uncached gateway, two cached entrypoints, seven SQLite Durable Object classes.
// Deploy with bin/ship.sh (never wrangler). Secrets: TOKEN_KEY_k1, MAGIC_TOKEN_HASHES (see .env.example).
// Its name, and everything it must share with no other Worker, are settings: ops/deployment.ts.
// A setting from the environment of `cf deploy`; empty when it is not set.
const setting = (name: string): string => [process.env[name]].join("");

const at = deployment(process.env);
// The retired Worker's name is free only once that Worker is deleted. bin/configured.ts asks Cloudflare and passes the
// answer on; a `cf deploy` typed by hand has not asked, and reads this file too, so it stops here. `cf` reads this
// file for every command, the one that asks included, so those that only read the platform go through: `cf` itself,
// with neither `deploy` nor `create` in it. Whatever builds this Worker is another program (measured with cf 1.0.0-rc.7).
const [, program = "", ...words] = process.argv;
const onlyReads = /[/\\]cf[/\\]bin[/\\]cf$/.test(program) && !words.includes("deploy") && !words.includes("create");
if (at.worker === RETIRED.worker && !onlyReads && setting("NAME_CHECKED") !== at.worker) throw new Error(`"${RETIRED.worker}" may still be the Worker this code replaces: deploy with bin/ship.sh, or through bin/configured.ts, which ask Cloudflare first (docs/production.md)`);

export default defineConfig({
  worker: {
    name: at.worker,
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    // Workers Observability only. Full sampling until traffic makes that impractical.
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 1 } },
    // AsyncLocalStorage alone (node:async_hooks): one request's RPC tally, see src/telemetry.ts.
    compatibilityFlags: ["nodejs_als"],
    // It answers at https://<name>.<the account's subdomain>.workers.dev.
    workersDev: true,
    env: {
      MODE: bindings.text("production"),
      // The id of the Worker version this code was uploaded as: the build id every RPC carries both ways (docs/rpc.md).
      VERSION: bindings.versionMetadata(),
      LIMITS: bindings.text("{}"),
      // Per-account rate limits (src/core/rate.ts, README "Rate limits"): Workers Rate Limiting, counted per location.
      READ_LIMIT: bindings.rateLimit({ namespace: at.rates.read, simple: RATE.read }),
      WRITE_LIMIT: bindings.rateLimit({ namespace: at.rates.write, simple: RATE.write }),
      TIGHT_LIMIT: bindings.rateLimit({ namespace: at.rates.tight, simple: RATE.tight }),
      // Accounts held to the tight allowance (src/settings.ts `tightAccounts`). Empty: none.
      RATE_LIMIT_TIGHT_ACCOUNTS: bindings.text(setting("RATE_LIMIT_TIGHT_ACCOUNTS")),
      // Cache settings (src/settings.ts). Empty means the default in code; set in the environment of `cf deploy`.
      CACHE_NAMESPACE: bindings.text(setting("CACHE_NAMESPACE")),
      CACHE_REVOCATIONS: bindings.text(setting("CACHE_REVOCATIONS")),
      CACHE_LIST: bindings.text(setting("CACHE_LIST")),
      CACHE_FLAGS: bindings.text(setting("CACHE_FLAGS")),
      CACHE_OVERRIDES: bindings.text(setting("CACHE_OVERRIDES")),
      // Whether POST /v1/accounts/{account_id}/import answers (src/settings.ts `importing`): IMPORT=on, only while moving data in.
      IMPORT: bindings.text(setting("IMPORT")),
      // The hard switch for fault injection (src/settings.ts, docs/chaos.md): FAULT_INJECTION=off injects nothing.
      FAULT_INJECTION: bindings.text(setting("FAULT_INJECTION")),
      MEMO_MS: bindings.text(setting("MEMO_MS")),
      // The ship drill (src/settings.ts): SHIP_DRILL=smoke-fails uploads a version whose smoke fails, to prove rollback.
      SHIP_DRILL: bindings.text(setting("SHIP_DRILL")),
      CACHE_FORGET: bindings.text(setting("CACHE_FORGET")),
      // The events stream -> its sink -> Basin table issues.events, one row per write (ops/basin/events.schema.json).
      // The reads stream -> its sink -> Basin table issues.reads, one row per read through a cache (reads.schema.json).
      READS: bindings.pipeline({ streamId: at.reads }),
      EVENTS: bindings.pipeline({ streamId: at.events }),
      // Analytics Engine: one point per gateway request, the source of the SLI (src/requests.ts, bin/q.ts).
      REQUESTS: bindings.analyticsEngineDataset({ name: at.dataset }),
      // Alerts (src/entry/alerts.ts), evaluated on the cron below. Empty: none are, and their two secrets are not asked for.
      ALERT_CHANNEL: bindings.text(at.alerts),
      ANALYTICS_ACCOUNT: bindings.text(at.account),
      ANALYTICS_DATASET: bindings.text(at.dataset),
      WORKER: bindings.text(at.worker),
      ...(at.alerts === "" ? {} : { ALERT_TARGET: bindings.secret(), ANALYTICS_TOKEN: bindings.secret() }),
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
      PoolDO: exports.durableObject({ storage: "sqlite" }),
      AccountDO: exports.durableObject({ storage: "sqlite" }),
      // Three objects, flags-0 to flags-2: the replicas of the global feature-flag ruleset (docs/flags.md).
      FlagReplicaDO: exports.durableObject({ storage: "sqlite" }),
    },
    // The canary (src/entry/canary.ts), every 5 minutes on one reused issue: approved by Ivar on 2026-12-07
    // (notebook/2026-12-05-build-log.md). No other cron or alarm ships without his approval. The alerts, when
    // they are on, are evaluated on this same firing.
    triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
  },
});
