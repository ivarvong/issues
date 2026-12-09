// The api and ledger suites: the real Worker in workerd, through @cloudflare/vitest-plugin.
//   pnpm run test:workers
// The Worker comes from cloudflare.config.ts. Its text and secret bindings are replaced here with test
// values, and envDir is off so that .env and .dev.vars are never read.
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { hexOf } from "./src/core/decode.ts";
import { NAMESPACE, RATE } from "./src/core/rate.ts";
import { TEST_MAGIC_TOKEN, TEST_TOKEN_KEY } from "./test/support/fixtures.ts";

const sha256Hex = async (s: string): Promise<string> => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

export default defineConfig({
  envDir: false,
  plugins: [
    cloudflareTest(async () => ({
      config: true,
      miniflare: {
        bindings: { MODE: "test", LIMITS: JSON.stringify({ max_revoked: 8 }), TOKEN_KEY_k1: TEST_TOKEN_KEY, MAGIC_TOKEN_HASHES: await sha256Hex(TEST_MAGIC_TOKEN), RATE_LIMIT_TIGHT_ACCOUNTS: "internal-ratelimit-test" },
        // The suites send far more than an account may in a minute; one test checks the 429 on the tight allowance.
        ratelimits: {
          READ_LIMIT: { namespace_id: NAMESPACE.read, simple: { limit: 1_000_000, period: 60 } },
          WRITE_LIMIT: { namespace_id: NAMESPACE.write, simple: { limit: 1_000_000, period: 60 } },
          TIGHT_LIMIT: { namespace_id: NAMESPACE.tight, simple: RATE.tight },
        },
      },
    })),
  ],
  test: { include: ["test/api/**/*.test.ts", "test/ledger/**/*.test.ts", "test/faults/**/*.test.ts", "test/fuzz/**/*.test.ts"], testTimeout: 30_000 },
});
