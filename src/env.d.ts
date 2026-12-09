// Types for ctx.exports and env. Kept by hand: `cf deploy` also generates .cloudflare/types.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index.ts");
    durableNamespaces: "IssueDO" | "NamespaceDO" | "IndexShard" | "AccountConfigDO" | "FlagReplicaDO";
  }
  interface Env {
    MAGIC_TOKEN_HASHES: string;
    VERSION: WorkerVersionMetadata; // { id, tag, timestamp } of the running Worker version: the RPC build id (src/rpc.ts)
    MODE: string; // "test" returns X-Touched and accepts LIMITS overrides; anything else is production
    // Pipelines stream `issues_events` -> Basin table issues.events (ops/basin/events.schema.json).
    // Pipelines stream `issues_reads` -> Basin table issues.reads (ops/basin/reads.schema.json).
    READS: { send(rows: readonly Readonly<Record<string, string | number | boolean>>[]): Promise<void> };
    // Analytics Engine dataset `issues_requests`: one point per gateway request (src/requests.ts).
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
    LIMITS: string; // JSON overrides for core/pool.ts LIMITS, honoured in test mode only
  }
}
