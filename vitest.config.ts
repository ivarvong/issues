import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["test/core/**/*.test.ts", "test/checker/**/*.test.ts"], testTimeout: 300_000 } });
