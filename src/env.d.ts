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
    LIMITS: string; // JSON overrides for core/pool.ts LIMITS, honoured in test mode only
  }
}
