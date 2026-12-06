// The RPC library against real Durable Objects (src/rpc, docs/rpc.md): version skew answered as `unsupported`,
// and an attempt that stalls replaced by one on a new stub. The object is a flag replica of its own, used by
// nothing else. Same door as the other fault tests.
import { exports } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { int } from "../../src/core/decode.ts";
import * as F from "../../src/core/flags.ts";
import { none, some } from "../../src/core/option.ts";
import { ANYWHERE } from "../../src/core/token.ts";
import { addressOf, door, faults, send } from "../../src/rpc.ts";
import type { Namespace } from "../../src/rpc/client.ts";
import { policy } from "../../src/rpc/policy.ts";
import type { Fault, Protocol } from "../../src/rpc/protocol.ts";
import { noFaults } from "../../src/rpc/protocol.ts";
import * as api from "../support/client.ts";

afterEach(() => {
  faults.decide = noFaults;
  vi.restoreAllMocks();
});
const logged = (): (() => readonly string[]) => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => none);
  return () => spy.mock.calls.map((c) => String(c[0]));
};
// Roomy: the suites run side by side, and an object's first call can take a while.
const QUICK = policy({ total_ms: 5_000, attempt_ms: 500, attempts: 2, backoff: { base_ms: 5, max_ms: 20, jitter: "full" }, hedge: none, runtime_retries: 0 });
const replica = addressOf({ namespace: exports.FlagReplicaDO, place: ANYWHERE, name: "flags-rpc-test" });
// A first call to a sleeping object can take over a second on a busy machine: each test's objects are woken
// under this bound first, so the tight bounds below measure the library and not the wake.
const PATIENT = policy({ total_ms: 10_000, attempt_ms: 5_000, attempts: 2, backoff: { base_ms: 5, max_ms: 20, jitter: "full" }, hedge: none, runtime_retries: 0 });

test("a message kind the object does not know, or fields it cannot read, is answered `unsupported`, and the caller's fallback runs; so is an object with no wire method at all", async () => {
  // The caller is one deploy ahead: its protocol has a kind (`census`) and a field (`store.note`) the object lacks.
  type Next = F.ReplicaMessage | Readonly<{ t: "census" }>;
  const NEXT: Protocol<Next, F.ReplicaReply> = { ...F.REPLICA_PROTOCOL, idempotency: { ...F.REPLICA_PROTOCOL.idempotency, census: "natural" }, fields: { ...F.REPLICA_PROTOCOL.fields, census: {} } };
  const lines = logged();
  await send({ protocol: F.REPLICA_PROTOCOL, address: replica, site: "flags.replica.0", message: { t: "read" }, policy: PATIENT, operation_id: none });
  const asked = await send({ protocol: NEXT, address: replica, site: "flags.replica.0", message: { t: "census" }, policy: QUICK, operation_id: none });
  // the named fallback: what this caller does when the object is older than it is
  const fallback = asked.t === "unsupported" ? await send({ protocol: NEXT, address: replica, site: "flags.replica.0", message: { t: "read" }, policy: QUICK, operation_id: none }) : asked;
  expect([asked.t, asked.t === "unsupported" && asked.reason, fallback.t, fallback.t === "answered" && fallback.reply.ruleset.version]).toEqual(["unsupported", "unknown_kind", "answered", 0]);
  // the object's own protocol, with a field of another type: the kind is known, the message is not
  const OTHER: Protocol<Readonly<{ t: "prepare"; version: number; ballot: number }>, F.ReplicaReply> = { object: "FlagReplicaDO", idempotency: { prepare: "natural" }, fields: { prepare: { version: int, ballot: int } }, reply: F.REPLICA_PROTOCOL.reply };
  expect(await send({ protocol: OTHER, address: replica, site: "flags.replica.0", message: { t: "prepare", version: 1, ballot: 1 }, policy: QUICK, operation_id: none })).toMatchObject({ t: "unsupported", reason: "undecodable_message" });
  // an object from before the library: AccountConfigDO has no `rpc` method yet
  const old = addressOf({ namespace: exports.AccountConfigDO as unknown as Namespace, place: ANYWHERE, name: "rpc-test-old" });
  await send({ protocol: F.REPLICA_PROTOCOL, address: old, site: "flags.replica.0", message: { t: "read" }, policy: PATIENT, operation_id: none });
  expect(await send({ protocol: F.REPLICA_PROTOCOL, address: old, site: "flags.replica.0", message: { t: "read" }, policy: QUICK, operation_id: none })).toMatchObject({ t: "unsupported", reason: "no_method", attempts: 1 });
  // both sides say so, with both build ids
  const said = (span: string, has: string): boolean => lines().some((l) => l.includes(`"span":"${span}"`) && l.includes(has) && l.includes('"caller_build"') && l.includes('"server_build"'));
  expect([said("rpc.call", '"reason":"unknown_kind"'), said("rpc.served", '"reason":"unknown_kind"'), said("rpc.call", '"reason":"no_method"'), said("rpc.served", '"woke":true')]).toEqual([true, true, true, true]);
});

test("an attempt that stalls past attempt_ms is given up on, and the next, on a new stub, answers inside total_ms", async () => {
  await send({ protocol: F.REPLICA_PROTOCOL, address: replica, site: "flags.replica.0", message: { t: "read" }, policy: QUICK, operation_id: none }); // the object is awake
  const lines = logged();
  const pass = door.pass;
  const passed = { sends: 0 };
  vi.spyOn(door, "pass").mockImplementation((at, work) => {
    passed.sends += 1;
    return passed.sends === 1 ? new Promise<never>(() => none) : pass(at, work);
  });
  const stubs = vi.spyOn(exports.FlagReplicaDO, "getByName");
  const started = Date.now();
  const sent = await send({ protocol: F.REPLICA_PROTOCOL, address: replica, site: "flags.replica.0", message: { t: "read" }, policy: QUICK, operation_id: none });
  const took = Date.now() - started;
  expect(sent).toMatchObject({ t: "answered", attempt: 2, attempts: 2 });
  expect([took >= 500, took < 5_000, passed.sends]).toEqual([true, true, 2]);
  // the first send never got as far as a stub; the second made its own
  expect(stubs.mock.calls.length).toBe(1);
  const call = lines().filter((l) => l.includes('"span":"rpc.call"'));
  expect(call.length).toBe(1);
  expect(JSON.parse(call[0] as string)).toMatchObject({ site: "flags.replica.0", object: "FlagReplicaDO", kind: "read", outcome: "answered", ended: "answered", attempts: 2, answered_by: 2, "attempt.1.outcome": "timeout", "attempt.2.outcome": "answered", skew: false });
});

test("the gateway says when it answered, every call is a line of its own, and an object says when it woke", async () => {
  const token = await api.mint("rpc-telemetry");
  const lines = logged();
  await api.call(token, "PUT", "/v1/namespaces/main", none, api.idem("main"));
  const made = await api.send(token, "PUT", "/v1/namespaces/main/issues/one", { title: "one" }, api.idem("one"));
  const said = (span: string): readonly Readonly<Record<string, unknown>>[] => lines().filter((l) => l.includes(`"span":"${span}"`)).map((l) => JSON.parse(l) as Readonly<Record<string, unknown>>);
  const calls = said("rpc.call");
  expect([made.status, said("gateway").every((l) => Number(l["answer_ms"]) >= 0), said("gateway").length]).toEqual([201, true, 2]);
  // two requests, two calls to `entity` (the namespace, the issue): two lines, where one span attribute used to hold the last
  expect([calls.filter((l) => l["site"] === "entity").length, new Set(calls.map((l) => l["call_id"])).size === calls.length, calls.every((l) => "bound_ms" in l && "took_ms" in l && "caller_build" in l)]).toEqual([2, true, true]);
  // config reads say which record they read
  expect(calls.filter((l) => l["site"] === "config").map((l) => l["kind"])).toContain("revocations");
  expect(said("entity.wake").map((l) => [l["cls"], l["outcome"]])).toEqual([["namespace", "absent"], ["issue", "absent"]]);
});

// ---- fault injection across a real wire -------------------------------------------------------------------
const injecting = (side: "client" | "server", fault: Fault): void => {
  faults.decide = (attempt) => (attempt.side === side && attempt.attempt === 1 && attempt.object === "FlagReplicaDO" ? some(fault) : none);
};
test("a fault injected at a real object reaches the caller as the real one would: classified, retried or not, and marked on both lines", async () => {
  const lines = logged();
  const read = async (fault: Fault): Promise<string> => {
    injecting("server", fault);
    const sent = await send({ protocol: F.REPLICA_PROTOCOL, address: replica, site: "flags.replica.0", message: { t: "read" }, policy: QUICK, operation_id: none });
    return sent.t === "answered" ? `answered by ${sent.attempt}` : sent.t === "unsupported" ? sent.reason : sent.t === "error" ? sent.class : sent.ended;
  };
  expect([await read({ t: "transient" }), await read({ t: "reply_lost" }), await read({ t: "overloaded" }), await read({ t: "fatal" }), await read({ t: "unsupported" }), await read({ t: "delay", ms: 30 })]).toEqual(["answered by 2", "answered by 2", "overloaded", "fatal", "unknown_kind", "answered by 1"]);
  const marked = (span: string): number => lines().filter((l) => l.includes(`"span":"${span}"`) && l.includes('"fault.injected":true')).length;
  expect([marked("rpc.call"), marked("rpc.served")]).toEqual([6, 6]);
});
