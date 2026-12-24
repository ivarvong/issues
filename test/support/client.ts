// A client for the Worker under test: every call goes through the gateway's fetch, as a real request would.
import { exports } from "cloudflare:workers";
import { expect } from "vitest";
import { touchedOf } from "../../src/core/cost.ts";
import { json, object, str } from "../../src/core/decode.ts";
import type { Decoder } from "../../src/core/decode.ts";
import { andThen, find, getOr, map, none, option, some } from "../../src/core/option.ts";
import type { Option } from "../../src/core/option.ts";
import type { Touched } from "../../src/core/types.ts";
import { TEST_MAGIC_TOKEN } from "./fixtures.ts";

// touched is none when the response carried no readable X-Touched header.
export type Got = Readonly<{ status: number; body: Option<unknown>; headers: Headers; touched: Option<Touched> }>;
type Headers_ = Readonly<Record<string, string>>;


export const call = async (token: string, method: string, path: string, body: Option<unknown>, headers: Headers_): Promise<Got> => {
  const init = { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers } };
  const res = await exports.default.fetch(new Request(`https://issues.test${path}`, body.t === "some" ? { ...init, body: JSON.stringify(body.value) } : init));
  const text = await res.text();
  return { status: res.status, body: json(text), headers: res.headers, touched: andThen(andThen(option(res.headers.get("x-touched")), json), touchedOf) };
};

// A body sent byte for byte, for what JSON.stringify cannot produce.
export const raw = async (token: string, method: string, path: string, body: BodyInit, headers: Headers_ = {}): Promise<Got> => {
  const res = await exports.default.fetch(new Request(`https://issues.test${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body }));
  return { status: res.status, body: json(await res.text()), headers: res.headers, touched: none };
};

export const get = (token: string, path: string, headers: Headers_ = {}): Promise<Got> => call(token, "GET", path, none, headers);
export const send = (token: string, method: string, path: string, body: unknown, headers: Headers_ = {}): Promise<Got> =>
  call(token, method, path, some(body), headers);

export const header = (got: Got, name: string): string => getOr(option(got.headers.get(name)), "");
export const read = <T>(got: Got, d: Decoder<T>): Option<T> => andThen(got.body, d);
export const errorCode = (got: Got): string => getOr(map(read(got, object({ error: object({ code: str }) })), (b) => b.error.code), "");

// A mint that was refused fails here, where it happened, and not later as a 401 for an empty token.
const tokenOf = (got: Got): string => {
  expect(got.status, "a token this test mints").toBe(201);
  return getOr(map(read(got, object({ token: str })), (b) => b.token), "");
};

// The ID of the account a test calls `name`: created by its first use, and the same one after. A reserved
// account (internal-*) is its own ID and needs no create.
export const accountId = async (name: string): Promise<string> => {
  const made = name.startsWith("internal-") ? none : some(await send(TEST_MAGIC_TOKEN, "POST", "/v1/accounts", { name }, { "idempotency-key": `account-${name}` }));
  const id = andThen(made, (got) => map(read(got, object({ account_id: str })), (body) => body.account_id));
  return getOr(id, name);
};
// The name of the object of class `cls` a request reached: names are made of IDs, so a test asks which it was.
export const objectReached = (got: Got, cls: string): string => getOr(andThen(got.touched, (ts) => map(find(ts, (t) => t.cls === cls && t.via === "direct"), (t) => t.name)), "");
// Mint from the magic token: an account-wide token for the account a test calls `name`.
export const mint = async (name: string): Promise<string> =>
  tokenOf(await send(TEST_MAGIC_TOKEN, "POST", "/v1/tokens", { account_id: await accountId(name), scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 600 }));
// Mint a narrower token from one already held.
export const narrow = async (token: string, scope: string, actions: readonly string[]): Promise<string> =>
  tokenOf(await send(token, "POST", "/v1/tokens", { scope, actions, ttl_seconds: 60 }));

export type World = Readonly<{ token: string; name: string; namespace: string }>;
// A token and a fresh namespace. Each test names its own, so tests do not depend on each other.
export const world = async (name: string): Promise<World> => {
  const token = await mint("acme");
  const namespace = `/v1/namespaces/${name}`;
  await call(token, "PUT", namespace, none, { "idempotency-key": name });
  return { token, name, namespace };
};

export const idem = (key: string): Headers_ => ({ "idempotency-key": key });
