// The operator's feature-flag endpoints, and the two flags seen from outside (docs/flags.md).
// The isolate that takes a flag write holds the new record at once, and every request here runs in that
// isolate, so a change is in force for the very next request. Each test that changes the global ruleset
// puts it back.
import { expect, test } from "vitest";
import { int, object, record, anything } from "../../src/core/decode.ts";
import { getOr, map, none } from "../../src/core/option.ts";
import { accountId, call, errorCode, get, header, idem, mint, read, send } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

const versionOf = (got: Got): number => getOr(map(read(got, object({ version: int })), (b) => b.version), -1);
const flagsOf = (got: Got): unknown => getOr<unknown>(map(read(got, object({ flags: record(anything) })), (b) => b.flags), "unreadable");
const put = (path: string, flags: unknown, version: number): Promise<Got> => send(TEST_MAGIC_TOKEN, "PUT", path, { flags }, { "if-match": `"${version}"` });
// Replace a flag document on top of whatever is current.
const replace = async (path: string, flags: unknown): Promise<Got> => put(path, flags, versionOf(await get(TEST_MAGIC_TOKEN, path)));
const fresh = async (account: string, namespace: string): Promise<Readonly<{ token: string; issues: string }>> => {
  const token = await mint(account);
  await call(token, "PUT", `/v1/namespaces/${namespace}`, none, idem(namespace));
  return { token, issues: `/v1/namespaces/${namespace}/issues` };
};
const indexed = async (token: string, path: string, method: string, key: string): Promise<readonly [number, string]> => {
  const made = await send(token, method, path, { title: key }, idem(key));
  return [made.status, header(made, "x-indexed")];
};

test("the operator reads and replaces the global ruleset; a stale If-Match is 412, an unknown flag 400, an account token 403", async () => {
  const before = await get(TEST_MAGIC_TOKEN, "/v1/flags");
  expect([before.status, header(before, "etag")]).toEqual([200, `"${versionOf(before)}"`]);
  expect(read(before, object({ registry: anything }))).toEqual({ t: "some", value: { registry: [{ name: "hedge_entity_reads", unit: "account", default: true }, { name: "index_await_put", unit: "issue", default: true }] } });
  const version = versionOf(before);
  const written = await put("/v1/flags", { hedge_entity_reads: { percentage: 50, salt: "s1" }, index_await_put: { percentage: 100 } }, version);
  expect([written.status, versionOf(written), header(written, "etag")]).toEqual([200, version + 1, `"${version + 1}"`]);
  const after = await get(TEST_MAGIC_TOKEN, "/v1/flags");
  expect([versionOf(after), flagsOf(after)]).toEqual([version + 1, { hedge_entity_reads: { percentage: 50, salt: "s1" }, index_await_put: { percentage: 100, salt: "" } }]);
  // the same write again is a replay of itself; a different write on the old version is stale
  expect([(await put("/v1/flags", { index_await_put: { percentage: 100 }, hedge_entity_reads: { salt: "s1", percentage: 50 } }, version)).status, versionOf(await get(TEST_MAGIC_TOKEN, "/v1/flags"))]).toEqual([200, version + 1]);
  const stale = await put("/v1/flags", {}, version);
  expect([stale.status, errorCode(stale)]).toEqual([412, "precondition_failed"]);
  const unknown = await put("/v1/flags", { no_such_flag: { percentage: 1 } }, version + 1);
  expect([unknown.status, errorCode(unknown), JSON.stringify(unknown.body).includes("no_such_flag")]).toEqual([400, "invalid_request", true]);
  expect((await send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: {} })).status).toBe(400); // If-Match is required
  expect((await put("/v1/flags", { index_await_put: { percentage: 1.005 } }, version + 1)).status).toBe(400);
  expect((await send(TEST_MAGIC_TOKEN, "PUT", "/v1/flags", { flags: {}, extra: 1 }, { "if-match": `"${version + 1}"` })).status).toBe(400);
  const token = await mint("flags-forbidden");
  const own = `/v1/accounts/${await accountId("flags-forbidden")}/flags`;
  const denied = [await get(token, "/v1/flags"), await send(token, "PUT", "/v1/flags", { flags: {} }, { "if-match": '"0"' }), await get(token, own), await send(token, "PUT", own, { flags: {} }, { "if-match": '"0"' })];
  expect(denied.map((d) => [d.status, errorCode(d)])).toEqual(denied.map(() => [403, "forbidden"]));
  expect((await replace("/v1/flags", {})).status).toBe(200);
});

test("an account override turns index_await_put off for one issue and not for another", async () => {
  const w = await fresh("flags-override", "main");
  const path = `/v1/accounts/${await accountId("flags-override")}/flags`;
  expect([versionOf(await get(TEST_MAGIC_TOKEN, path)), (await put(path, { index_await_put: { issues: { "main/quiet": false } } }, 0)).status]).toEqual([0, 200]);
  expect(flagsOf(await get(TEST_MAGIC_TOKEN, path))).toEqual({ index_await_put: { namespaces: {}, issues: { "main/quiet": false } } });
  expect(await indexed(w.token, `${w.issues}/quiet`, "PUT", "quiet")).toEqual([201, "false"]);
  expect(await indexed(w.token, `${w.issues}/loud`, "PUT", "loud")).toEqual([201, "true"]);
  // not waited for is not lost: the put had left, and the row is there
  expect((await send(w.token, "PATCH", `${w.issues}/quiet`, { title: "still quiet" })).headers.get("x-indexed")).toBe("false");
  expect(getOr(map(read(await get(w.token, `${w.issues}?state=all`), object({ items: anything })), (b) => JSON.stringify(b.items).includes("still quiet")), false)).toBe(true);
  expect([(await put(path, {}, 0)).status, (await put(path, { index_await_put: { issues: { "Main/Quiet": false } } }, 1)).status, (await get(TEST_MAGIC_TOKEN, "/v1/accounts/Not-Lower/flags")).status, (await get(TEST_MAGIC_TOKEN, `${path}?jurisdiction=mars`)).status]).toEqual([412, 400, 400, 400]);
});

test("index_await_put at 0% makes a fresh account's creates answer X-Indexed: false, and at its default they wait again", async () => {
  const w = await fresh("flags-fresh", "main");
  expect(await indexed(w.token, `${w.issues}/before`, "PUT", "before")).toEqual([201, "true"]);
  expect((await replace("/v1/flags", { index_await_put: { percentage: 0 } })).status).toBe(200);
  const during = [await indexed(w.token, `${w.issues}/during`, "PUT", "during"), await indexed(w.token, w.issues, "POST", "generated")];
  // an account-wide override is more specific than the percentage
  expect((await replace(`/v1/accounts/${await accountId("flags-fresh")}/flags`, { index_await_put: { account: true } })).status).toBe(200);
  const overridden = await indexed(w.token, `${w.issues}/overridden`, "PUT", "overridden");
  expect((await replace("/v1/flags", {})).status).toBe(200);
  expect([during, overridden, await indexed(w.token, `${w.issues}/after`, "PUT", "after")]).toEqual([[[201, "false"], [201, "false"]], [201, "true"], [201, "true"]]);
});
