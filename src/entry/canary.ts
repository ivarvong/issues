// Canary: each minute, in a dedicated namespace, exercise the stated guarantees through the same
// handler real requests use, and record pass or fail as span attributes.
//
//   create -> list with the read token (must include it) -> patch -> list again (must include the new
//   revision) -> comment -> read (must show the comment count)
import { array, int, json, object, str } from "../core/decode.ts";
import type { Decoder } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, lookup, map, none, some } from "../core/option.ts";
import * as T from "../core/token.ts";
import { annotate } from "../telemetry.ts";
import { sign } from "./auth.ts";

const ACCOUNT = "canary";
const NAMESPACE = "canary";
const BASE = `https://canary.internal/v1/namespaces/${NAMESPACE}`;

type Got = Readonly<{ status: number; body: Option<unknown>; read_token: string; indexed: boolean }>;
type Send = (sent: Readonly<{ method: string; url: string; body: Option<unknown>; headers: Readonly<Record<string, string>> }>) => Promise<Got>;

const item = object({ key: str, revision: int });
const items: Decoder<readonly Readonly<{ key: string; revision: number }>[]> = (u) => map(object({ items: array(item) })(u), (b) => b.items);

type Check = Readonly<{ name: string; pass: boolean }>;
type Flow = Readonly<{ checks: readonly Check[]; indexed: number }>;

const flow = async (send: Send, run: string): Promise<Flow> => {
  const idem = { "idempotency-key": run };
  const namespace = await send({ method: "PUT", url: BASE, body: none, headers: { "idempotency-key": "canary" } });
  const created = await send({ method: "POST", url: `${BASE}/issues`, body: some({ title: `canary ${run}` }), headers: idem });
  const key = getOr(map(andThen(created.body, item), (i) => i.key), "");
  const listed = async (token: string, revision: number): Promise<boolean> => {
    const page = await send({ method: "GET", url: `${BASE}/issues?state=all&per_page=100`, body: none, headers: { "x-read-token": token } });
    return getOr(map(andThen(page.body, items), (rows) => rows.some((r) => r.key === key && r.revision >= revision)), false);
  };
  // Guarantee: a list with a read token, started after an awaited write returned indexed, includes that revision.
  const list1 = created.indexed ? await listed(created.read_token, 1) : true;
  const patched = await send({ method: "PATCH", url: `${BASE}/issues/${key}`, body: some({ title: `canary ${run} patched` }), headers: {} });
  const list2 = patched.indexed ? await listed(patched.read_token, 2) : true;
  const commented = await send({ method: "POST", url: `${BASE}/issues/${key}/comments`, body: some({ body: "canary" }), headers: {} });
  // Guarantee: a single-entity read returns the latest committed revision.
  const read = await send({ method: "GET", url: `${BASE}/issues/${key}`, body: none, headers: {} });
  const closed = await send({ method: "PATCH", url: `${BASE}/issues/${key}`, body: some({ state: "closed" }), headers: {} });
  // `indexed=false` is an honest answer, not a broken guarantee (the awaited put has a 200 ms bound and the
  // cron may run far from the objects). It is reported, and the list checks apply only when it was true.
  const checks = [
    { name: "namespace", pass: namespace.status === 200 || namespace.status === 201 },
    { name: "create", pass: created.status === 201 && key !== "" },
    { name: "list_after_create", pass: list1 },
    { name: "patch", pass: patched.status === 200 },
    { name: "list_after_patch", pass: list2 },
    { name: "comment", pass: commented.status === 201 },
    { name: "read_latest", pass: getOr(map(andThen(read.body, item), (i) => i.revision === 3), false) },
    { name: "close", pass: closed.status === 200 },
  ];
  return { checks, indexed: (created.indexed ? 1 : 0) + (patched.indexed ? 1 : 0) };
};

type Answered = Readonly<{ answer: Readonly<{ status: number; body: Option<string>; headers: Readonly<Record<string, string>> }> }>;
type Handle = (ctx: ExecutionContext, env: Cloudflare.Env, request: Request) => Promise<Answered>;

export const runCanary = async (ctx: ExecutionContext, env: Cloudflare.Env, handle: Handle): Promise<readonly Check[]> => {
  const now = Date.now();
  const claims = T.mint(
    { t: "magic" },
    { account: some(ACCOUNT), scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 300, jurisdiction: none, location_hint: none },
    { now_s: Math.floor(now / 1000), token_id: crypto.randomUUID() },
  );
  const token = claims.t === "ok" ? await sign(env, "k1", claims.value) : none;
  const send: Send = async ({ method, url, body, headers }) => {
    const init = { method, headers: { authorization: `Bearer ${getOr(token, "")}`, "content-type": "application/json", ...headers } };
    const request = body.t === "some" ? new Request(url, { ...init, body: JSON.stringify(body.value) }) : new Request(url, init);
    const { answer } = await handle(ctx, env, request);
    return {
      status: answer.status,
      body: andThen(answer.body, json),
      read_token: getOr(lookup(answer.headers, "x-read-token"), ""),
      indexed: getOr(lookup(answer.headers, "x-indexed"), "false") === "true",
    };
  };
  const ran: Flow = token.t === "some" ? await flow(send, `${now}-${crypto.randomUUID().slice(0, 8)}`) : { checks: [{ name: "token", pass: false }], indexed: 0 };
  const checks = ran.checks;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  annotate("canary", {
    op: "canary",
    pass: failed.length === 0,
    result: failed.length === 0 ? "pass" : "fail",
    failed: failed.join(","),
    checks: checks.length,
    "canary.indexed": ran.indexed, // of 2 awaited writes
  });
  return checks;
};
