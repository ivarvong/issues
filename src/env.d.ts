// Types for ctx.exports and env. Kept by hand: `cf deploy` also generates .cloudflare/types.
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./index.ts");
    durableNamespaces: "IssueDO" | "NamespaceDO" | "IndexShard" | "AccountConfigDO";
  }
  interface Env {
    MAGIC_TOKEN_HASHES: string;
    MODE: string; // "test" returns X-Touched and accepts LIMITS overrides; anything else is production
    // Pipelines stream `issues_revisions` -> Basin table issues.revisions (ops/basin/revisions.schema.json).
    EVENTS: { send(rows: readonly Readonly<Record<string, string | number>>[]): Promise<void> };
    // Workers Analytics Engine dataset issues_revisions: one point per committed revision (fast, sampled, no ack).
    METRICS: { writeDataPoint(point: Readonly<{ indexes: readonly string[]; blobs: readonly string[]; doubles: readonly number[] }>): void };
    // Pipelines stream `issues_shard_sizes` -> Basin table issues.shard_sizes (ops/basin/shards.schema.json).
    SHARD_STATS: { send(rows: readonly Readonly<Record<string, string | number | boolean>>[]): Promise<void> };
    LIMITS: string; // JSON overrides for core/pool.ts LIMITS, honoured in test mode only
  }
}
