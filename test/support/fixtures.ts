// Fixed test-only credentials for the workerd suites. They are public and guard nothing: the test Worker
// runs locally with these in place of the real secrets, and no deployed Worker accepts them.
export const TEST_MAGIC_TOKEN = "test-magic-token-not-a-secret";
export const TEST_TOKEN_KEY = "test-signing-key-not-a-secret";
