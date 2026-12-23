// What an answer says about the inside of the service: to a customer nothing, and to the service's own callers what
// their tools need. The suites run with MODE=test, which adds headers of its own, so these run as production does.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, expect, test } from "vitest";
import { measured, tokenFor, worse } from "../../bin/gate.ts";
import { fromAnother } from "../../bin/steady.ts";
import { none } from "../../src/core/option.ts";
import { accountId, call, errorCode, get, idem, mint, send } from "../support/client.ts";
import type { Got } from "../support/client.ts";
import { TEST_MAGIC_TOKEN } from "../support/fixtures.ts";

beforeAll(() => void Reflect.set(env, "MODE", "production"));
afterAll(() => void Reflect.set(env, "MODE", "test"));

const ALLOWED = ["allow", "cache-control", "content-length", "content-type", "etag", "link", "location", "retry-after", "www-authenticate", "x-request-id"];
const others = (got: Got): readonly string[] => [...got.headers.keys()].filter((name) => !ALLOWED.includes(name));
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("every answer to a customer, good or refused, has a request ID of its own and no header that is not documented", async () => {
  const token = await mint("exposure");
  const space = "/v1/namespaces/shown";
  const answers = [
    await call(token, "PUT", space, none, idem("shown")),
    await send(token, "PUT", `${space}/issues/one`, { title: "One" }, idem("one")),
    await send(token, "PATCH", `${space}/issues/one`, { title: "Two" }),
    await send(token, "POST", `${space}/issues/one/comments`, { body: "hello" }, idem("c")),
    await get(token, `${space}/issues/one`),
    await get(token, `${space}/issues`),
    await get(token, "/v1/namespaces"),
    await get(token, "/v1/export"),
    await get(token, "/v1/tokens"),
    await get(token, "/v1/tokens/self"),
    await get(token, `${space}/issues/none`),
    await get(token, "/nowhere"),
    await get("garbage", space),
    await call(token, "DELETE", space, none, {}),
  ];
  expect(answers.map((got) => got.status)).toEqual([201, 201, 200, 201, 200, 200, 200, 200, 200, 200, 404, 404, 401, 405]);
  expect(answers.flatMap(others)).toEqual([]);
  const ids = answers.map((got) => String(got.headers.get("x-request-id")));
  expect([ids.every((id) => REQUEST_ID.test(id)), new Set(ids).size]).toEqual([true, ids.length]);
  // Nothing inside: no object's name or ID, no shard, no pool, in any body.
  expect(answers.map((got) => JSON.stringify(got.body)).filter((body) => /ns_[a-z2-7]{26}|shard|pool|DurableObject/i.test(body))).toEqual([]);
});

test("a customer's token reaches none of the operator's endpoints, the audit included", async () => {
  const [token, account_id] = [await mint("exposure"), await accountId("exposure")];
  const refused = await Promise.all([get(token, `/v1/accounts/${account_id}/namespaces/shown/audit`), send(token, "POST", "/v1/accounts", { name: "x" }, idem("x")), get(token, "/v1/flags"), get(token, "/v1/faults"), get(token, `/v1/accounts/${account_id}/flags`)]);
  expect(refused.map((got) => [got.status, errorCode(got)])).toEqual(refused.map(() => [403, "forbidden"]));
  expect((await get(token, "/v1/namespaces/shown/audit")).status).toBe(404);
  expect((await get(TEST_MAGIC_TOKEN, `/v1/accounts/${account_id}/namespaces/shown/audit`)).status).toBe(200);
});

test("the service's own callers are told the build that answered and whether a write was indexed, which the release gate and the tools read", async () => {
  const internal = await mint("internal-exposure");
  await call(internal, "PUT", "/v1/namespaces/own", none, idem("own"));
  const made = await send(internal, "PUT", "/v1/namespaces/own/issues/one", { title: "One" }, idem("one"));
  expect(others(made).toSorted()).toEqual(["x-build", "x-indexed"]);
  expect(others(await get(TEST_MAGIC_TOKEN, "/v1/namespaces"))).toEqual(["x-build"]);
});

test("a request refused before its token is looked at names the build to the service's own callers, and to nobody else", async () => {
  const [internal, customer] = [await mint("internal-exposure"), await mint("exposure")];
  // As bin/smoke.ts sends it, and the three other refusals made from the method and path alone.
  const refusals = async (token: string): Promise<readonly Got[]> => [
    await send(token, "PUT", "/v1/namespaces/own/issues/bad:name", { title: "x" }, idem("bad")),
    await get(token, "/nowhere"),
    await call(token, "DELETE", "/v1/namespaces/own", none, {}),
    await call(token, "DELETE", "/v1/namespaces/own/issues/one/comments/01", none, {}),
  ];
  const [own, operator, told, forged] = [await refusals(internal), await refusals(TEST_MAGIC_TOKEN), await refusals(customer), await refusals(`${internal.slice(0, -4)}AAAA`)];
  expect([own, operator, told, forged].map((answers) => answers.map((got) => got.status))).toEqual([own, operator, told, forged].map(() => [400, 404, 405, 400]));
  expect([...own, ...operator].map((got) => others(got))).toEqual([...own, ...operator].map(() => ["x-build"]));
  // It is the build every other answer names, so a pinned smoke takes it for that version's, and not for another's.
  const version = String((await get(internal, "/v1/namespaces")).headers.get("x-build"));
  const judged = (asked: string): readonly boolean[] => own.map((got) => fromAnother({ version: asked, status: got.status, build: String(got.headers.get("x-build")) }));
  expect([judged(version), judged("another")]).toEqual([own.map(() => false), own.map(() => true)]);
  expect([...told, ...forged].flatMap(others)).toEqual([]);
});

test("the release gate's load runs against the service: every request is answered as it should be, and a second release finds its issues there", async () => {
  const network = (url: string, init: RequestInit): Promise<Response> => exports.default.fetch(new Request(url, init));
  const base = "https://issues.test";
  const token = await tokenFor({ send: network, base, magic: TEST_MAGIC_TOKEN });
  expect(token.t).toBe("some");
  const target = { send: network, base, headers: { authorization: `Bearer ${token.t === "some" ? token.value : ""}` }, build: "" };
  const [first, second] = [await measured({ target, run: "one", requests: 60, at_once: 8 }), await measured({ target, run: "two", requests: 60, at_once: 8 })];
  expect([first, second].map((got) => (got.t === "ok" ? got.value.filter((sample) => sample.good).length : got.error))).toEqual([60, 60]);
  // Answers from another version than the one asked for are failures, whatever they say.
  const wrong = await measured({ target: { ...target, build: "another" }, run: "three", requests: 20, at_once: 8 });
  expect(wrong.t === "ok" && first.t === "ok" ? worse({ before: first.value, now: wrong.value, least: 20 }).some((why) => why.startsWith("20 of 20 requests failed")) : false).toBe(true);
});
