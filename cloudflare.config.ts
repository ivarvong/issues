import { bindings, defineConfig, exports, triggers } from "cf/config";

// One Worker: an uncached gateway, two cached entrypoints, four SQLite Durable Object classes.
// Deploy with `cf deploy` (never wrangler). Secrets: TOKEN_KEY_k1, MAGIC_TOKEN_HASHES (see .env.example).
export default defineConfig({
  worker: {
    name: "issues",
    compatibilityDate: "2026-12-01",
    entrypoint: "src/index.ts",
    // Workers Observability only. Full sampling until traffic makes that impractical.
    observability: { enabled: true, traces: { enabled: true, headSamplingRate: 1 } },
    env: {
      MODE: bindings.text("production"),
      LIMITS: bindings.text("{}"),
      // Stream issues_events -> sink issues_events_sink -> Basin table issues.events in R2 bucket issues-events.
      EVENTS: bindings.pipeline({ streamId: "47df871f12364d3c99ac05687fbe214d" }),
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
    },
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
  },
});
