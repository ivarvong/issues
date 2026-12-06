// An isolate's own copies of the config records (src/entry/config.ts): never replaced by an older answer.
// Same door as flags.test.ts, and the same kind of clock. vitest has no Workers Cache, so a read of a record
// reaches the entrypoint behind the cache and the object behind that: an old answer is made here by holding
// a real one back at the door.
import { afterEach, expect, test, vi } from "vitest";
import { object, str } from "../../src/core/decode.ts";
import { getOr } from "../../src/core/option.ts";
import { door } from "../../src/rpc.ts";
import { errorCode, get, mint, read, send } from "../support/client.ts";

const real = Date.now.bind(Date);
const clock = { ahead_ms: 0 };
Date.now = (): number => real() + clock.ahead_ms;
// Past LIMITS.refresh_after_ms (1 s) and well inside LIMITS.trust_ms (25 s): a copy that is still trusted, and
// is read again behind the answer. The clock only ever moves forward.
const age = (): void => {
  clock.ahead_ms += 2_000;
};
const pass = door.pass;
afterEach(() => {
  vi.restoreAllMocks();
});
const settle = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
// Every read of a config record is made at once, and its answer is handed over `ms` later.
const late = (ms: number): void => {
  vi.spyOn(door, "pass").mockImplementation((at, work) => (at === "config" ? work().then((answer) => settle(ms).then(() => answer)) : pass(at, work)));
};

// A read-only token minted from `root`, with the id it is revoked by.
const minted = async (root: string): Promise<Readonly<{ token: string; token_id: string }>> =>
  getOr(read(await send(root, "POST", "/v1/tokens", { scope: "*", actions: ["read"], ttl_seconds: 60 }), object({ token: str, token_id: str })), { token: "", token_id: "" });
const NAMESPACES = "/v1/namespaces";

test("a read of the revocation record that began before a revoke and lands after it does not bring the token back", async () => {
  const root = await mint("config-faults-late");
  const child = await minted(root);
  expect((await get(child.token, NAMESPACES)).status).toBe(200); // the isolate now holds the account's record
  age();
  late(300);
  expect((await get(root, NAMESPACES)).status).toBe(200); // answered by the copy; the read behind it is made now and lands in 300 ms
  await settle(50);
  expect((await send(root, "POST", "/v1/tokens/revoke", { token_id: child.token_id })).status).toBe(200);
  expect(errorCode(await get(child.token, NAMESPACES))).toBe("token_revoked");
  await settle(400); // the answer from before the revoke has landed
  expect(errorCode(await get(child.token, NAMESPACES))).toBe("token_revoked");
});
