// Canary: every 5 minutes (cron `*/5 * * * *`, approved by Ivar 2026-12-07), in a dedicated namespace, exercise
// the stated guarantees through the same handler real requests use, and record pass or fail as span attributes.
// It keeps one issue for good (key `canary`) instead of creating one per run:
//
//   ensure the namespace -> ensure the issue (a create with a fixed Idempotency-Key: 201 once, a 200 replay
//   after) -> reopen it (a patch) -> list until it has that revision -> patch -> list until it has the new
//   revision -> comment -> read (must show the latest revision) -> close
//
// Each complete run moves the issue's revision by exactly 4 (reopen, patch, comment, close) and adds one comment.
import { array, int, json, object, str } from "../core/decode.ts";
import type { Decoder } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, lookup, map, none, some } from "../core/option.ts";
import { LIMITS } from "../core/pool.ts";
import * as T from "../core/token.ts";
import { annotate } from "../telemetry.ts";
import { sign } from "./auth.ts";

const ACCOUNT = "internal-canary";
const NAMESPACE = "canary";
const BASE = `https://canary.internal/v1/namespaces/${NAMESPACE}`;
// The one issue every run uses. Its create is always the same request (this key, this Idempotency-Key, this
// body), so after the first run it is answered as a replay: 200 and the issue as it is now.
const ISSUE = "canary";
const ISSUE_URL = `${BASE}/issues/${ISSUE}`;
const ENSURE_KEY = "canary-issue";

type Got = Readonly<{ status: number; body: Option<unknown>; indexed: boolean }>;
type Send = (sent: Readonly<{ method: string; url: string; body: Option<unknown>; headers: Readonly<Record<string, string>> }>) => Promise<Got>;

const item = object({ key: str, revision: int });
const items: Decoder<readonly Readonly<{ key: string; revision: number }>[]> = (u) => map(object({ items: array(item) })(u), (b) => b.items);

type Check = Readonly<{ name: string; pass: boolean }>;
// `issue`: the issue's key as the ensure answered it. `revision`: its revision when the run began.
// `statuses`: the HTTP status each step was answered with. The canary calls the handler in process, so its
// requests write no wide event and no Analytics Engine point of their own: without these, a failed check does
// not say what it got (notebook, 2026-12-08 22:00 UTC: a namespace PUT that was a 503 had to be inferred).
type Flow = Readonly<{ checks: readonly Check[]; indexed: number; list_asks: number; issue: string; revision: number; statuses: Readonly<Record<string, number>> }>;

// The promise a client is given (README, "Seeing your own write"): a write that answered X-Indexed: true is in
// every list sent 10 seconds (LIMITS.list_ms) or more after its response. A list sent sooner may share the
// answer of an identical list that was already being computed and read the index before the write. So the
// canary does what a client must: it asks at once, then every 2 seconds, and its last ask is sent 10 seconds
// or more after the write answered. That one must have the write.
const ASK_EVERY_MS = 2_000;
const ASKS = 1 + Math.ceil(LIMITS.list_ms / ASK_EVERY_MS);
const pause = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
// `asks`: how many lists were sent. 1 means the first list had the write.
type Seen = Readonly<{ seen: boolean; asks: number }>;
const UNASKED: Seen = { seen: true, asks: 0 };

const flow = async (send: Send, run: string): Promise<Flow> => {
  const namespace = await send({ method: "PUT", url: BASE, body: none, headers: { "idempotency-key": "canary" } });
  const ensured = await send({ method: "PUT", url: ISSUE_URL, body: some({ title: "canary" }), headers: { "idempotency-key": ENSURE_KEY } });
  const found = andThen(ensured.body, item);
  const key = getOr(map(found, (i) => i.key), "");
  // The revision the run starts from; the checks below are relative to it.
  const start = getOr(map(found, (i) => i.revision), 0);
  const listed = async ({ revision, ask }: Readonly<{ revision: number; ask: number }>): Promise<Seen> => {
    const page = await send({ method: "GET", url: `${BASE}/issues?state=all&per_page=100`, body: none, headers: {} });
    const seen = getOr(map(andThen(page.body, items), (rows) => rows.some((r) => r.key === key && r.revision >= revision)), false);
    return !seen && ask < ASKS ? pause(ASK_EVERY_MS).then(() => listed({ revision, ask: ask + 1 })) : { seen, asks: ask };
  };
  // The title is new each run, so the reopen moves the revision even when the issue is already open (a run
  // that stopped before its close).
  const reopened = await send({ method: "PATCH", url: ISSUE_URL, body: some({ title: `canary ${run}`, state: "open" }), headers: { "idempotency-key": `${run}-reopen` } });
  const list1 = reopened.indexed ? await listed({ revision: start + 1, ask: 1 }) : UNASKED;
  const patched = await send({ method: "PATCH", url: ISSUE_URL, body: some({ title: `canary ${run} patched` }), headers: { "idempotency-key": `${run}-patch` } });
  const list2 = patched.indexed ? await listed({ revision: start + 2, ask: 1 }) : UNASKED;
  const commented = await send({ method: "POST", url: `${ISSUE_URL}/comments`, body: some({ body: "canary" }), headers: { "idempotency-key": `${run}-comment` } });
  // Guarantee: a single-entity read returns the latest committed revision: the start plus reopen, patch and comment.
  const read = await send({ method: "GET", url: ISSUE_URL, body: none, headers: {} });
  const closed = await send({ method: "PATCH", url: ISSUE_URL, body: some({ state: "closed" }), headers: { "idempotency-key": `${run}-close` } });
  // `indexed=false` is an honest answer, not a broken guarantee (the awaited put has a 200 ms bound and the
  // cron may run far from the objects). It is reported, and the list checks apply only when it was true.
  const checks = [
    { name: "namespace", pass: namespace.status === 200 || namespace.status === 201 },
    // 201 on the first run ever, a 200 replay of the same create on every run after it.
    { name: "ensure_issue", pass: (ensured.status === 200 || ensured.status === 201) && key === ISSUE && start > 0 },
    { name: "reopen", pass: reopened.status === 200 },
    { name: "list_after_reopen", pass: list1.seen },
    { name: "patch", pass: patched.status === 200 },
    { name: "list_after_patch", pass: list2.seen },
    { name: "comment", pass: commented.status === 201 },
    { name: "read_latest", pass: getOr(map(andThen(read.body, item), (i) => i.revision === start + 3), false) },
    { name: "close", pass: closed.status === 200 },
  ];
  return {
    checks,
    indexed: (reopened.indexed ? 1 : 0) + (patched.indexed ? 1 : 0),
    list_asks: Math.max(list1.asks, list2.asks),
    issue: key,
    revision: start,
    statuses: { namespace: namespace.status, ensure_issue: ensured.status, reopen: reopened.status, patch: patched.status, comment: commented.status, read: read.status, close: closed.status },
  };
};

// Whether a cron firing runs the canary. The approved cadence is every 5 minutes. On 2026-12-07 the platform
// kept firing the old `* * * * *` schedule for more than 20 minutes after `cf deploy` reported `*/5 * * * *`
// (notebook), so the cadence is held here too: a firing runs when it carries the approved schedule, or when
// the minute it was scheduled for is a multiple of 5. Any other firing is skipped and says so.
const CANARY_CRON = "*/5 * * * *";
const CANARY_EVERY_MINUTES = 5;
export type Firing = Readonly<{ t: "run" }> | Readonly<{ t: "skip"; cron: string }>;
export const firing = ({ cron, scheduled_time }: Readonly<{ cron: string; scheduled_time: number }>): Firing =>
  cron === CANARY_CRON || Math.floor(scheduled_time / 60_000) % CANARY_EVERY_MINUTES === 0 ? { t: "run" } : { t: "skip", cron };

type Answered = Readonly<{ answer: Readonly<{ status: number; body: Option<string>; headers: Readonly<Record<string, string>> }> }>;
type Handle = (ctx: ExecutionContext, env: Cloudflare.Env, request: Request) => Promise<Answered>;

export const runCanary = async (ctx: ExecutionContext, env: Cloudflare.Env, handle: Handle): Promise<readonly Check[]> => {
  const now = Date.now();
  const claims = T.mint(
    { t: "magic" },
    { account: some(ACCOUNT), scope: "*", actions: ["read", "write", "admin"], ttl_seconds: 300, jurisdiction: none, location_hint: none },
    { now, token_id: crypto.randomUUID() },
  );
  const token = claims.t === "ok" ? await sign(env, "k1", claims.value) : none;
  const send: Send = async ({ method, url, body, headers }) => {
    const init = { method, headers: { authorization: `Bearer ${getOr(token, "")}`, "content-type": "application/json", ...headers } };
    const request = body.t === "some" ? new Request(url, { ...init, body: JSON.stringify(body.value) }) : new Request(url, init);
    const { answer } = await handle(ctx, env, request);
    return {
      status: answer.status,
      body: andThen(answer.body, json),
      indexed: getOr(lookup(answer.headers, "x-indexed"), "false") === "true",
    };
  };
  const ran: Flow =
    token.t === "some"
      ? await flow(send, `${now}-${crypto.randomUUID().slice(0, 8)}`)
      : { checks: [{ name: "token", pass: false }], indexed: 0, list_asks: 0, issue: "", revision: 0, statuses: {} };
  const checks = ran.checks;
  const failed = checks.filter((c) => !c.pass).map((c) => c.name);
  annotate("canary", {
    op: "canary",
    pass: failed.length === 0,
    result: failed.length === 0 ? "pass" : "fail",
    failed: failed.join(","),
    checks: checks.length,
    "canary.indexed": ran.indexed, // of 2 awaited writes
    "canary.list_asks": ran.list_asks, // the most lists either write needed before a list had it. 1: the first list did.
    "canary.issue": ran.issue, // the one issue every run uses
    "canary.revision": ran.revision, // its revision when the run began: 4 more than at the start of the last complete run
    // canary.status.namespace, canary.status.ensure_issue, ...: what each step was answered with.
    ...Object.fromEntries(Object.entries(ran.statuses).map(([step, status]) => [`canary.status.${step}`, status])),
  });
  return checks;
};
