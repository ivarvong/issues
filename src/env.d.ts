// Types for ctx.exports and env. Kept by hand: `cf deploy` also generates .cloudflare/types.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index.ts");
    durableNamespaces: "IssueDO" | "NamespaceDO" | "IndexShard" | "PoolDO" | "AccountDO" | "FlagReplicaDO";
  }
  interface Env {
    MAGIC_TOKEN_HASHES: string;
    VERSION: WorkerVersionMetadata; // { id, tag, timestamp } of the running Worker version: the RPC build id (src/rpc.ts)
    MODE: string; // "test" returns X-Touched and accepts LIMITS overrides; anything else is production
    // The events stream -> Basin table issues.events (ops/basin/events.schema.json).
    // The reads stream -> Basin table issues.reads (ops/basin/reads.schema.json).
    READS: { send(rows: readonly Readonly<Record<string, string | number | boolean>>[]): Promise<void> };
    // The Analytics Engine dataset (ops/deployment.ts): one point per gateway request (src/requests.ts).
    REQUESTS: AnalyticsEngineDataset;
    EVENTS: { send(rows: readonly Readonly<Record<string, string | number | boolean>>[]): Promise<void> };
    // Cache settings, see settings.ts. Empty or absent means the default.
    CACHE_NAMESPACE: string;
    CACHE_REVOCATIONS: string;
    CACHE_LIST: string;
    CACHE_FLAGS: string;
    CACHE_OVERRIDES: string;
    FAULT_INJECTION: string; // "off" injects no fault whatever the fault rules say (settings.ts, docs/chaos.md)
    MEMO_MS: string;
    SHIP_DRILL: string; // "smoke-fails" marks every response for bin/smoke.ts to refuse (settings.ts, the ship drill)
    CACHE_FORGET: string;
    // Rate Limiting bindings, one per allowance (core/rate.ts, entry/limit.ts), keyed by account.
    READ_LIMIT: RateLimit;
    WRITE_LIMIT: RateLimit;
    TIGHT_LIMIT: RateLimit;
    RATE_LIMIT_TIGHT_ACCOUNTS: string; // accounts held to the tight allowance, comma-separated (settings.ts)
    IMPORT: string; // "on" lets an operator import (settings.ts, docs/production.md)
    // Alerts (src/entry/alerts.ts, ops/deployment.ts). The two secrets are there only when ALERT_CHANNEL is set.
    ALERT_CHANNEL: string; // "webhook", "pagerduty", or "" for no alerts
    ALERT_TARGET: string; // secret: the webhook's address, or PagerDuty's routing key
    ANALYTICS_TOKEN: string; // secret: a Cloudflare API token that may read this account's analytics, and nothing else
    ANALYTICS_ACCOUNT: string;
    ANALYTICS_DATASET: string;
    WORKER: string; // this Worker's own name, for what the alerts say
    LIMITS: string; // JSON overrides for core/pool.ts LIMITS, honoured in test mode only
  }
}
