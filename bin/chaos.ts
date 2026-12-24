// Chaos experiments against a deploy (docs/chaos.md): write a fault rule with a short end time, drive a small
// load from the account internal-chaos, check the hypothesis, clear the rule, print a verdict.
//   node --env-file=.env bin/chaos.ts --list
//   node --env-file=.env bin/chaos.ts --run entity-read-stall [--base https://...]   (default: ISSUES_URL)
//   node --env-file=.env bin/chaos.ts --kill                                          (the kill switch, alone)
// Exit status: 0 when the hypothesis was confirmed (or the kill switch cleared the rules), 1 otherwise.
//
// What every run holds to, whatever the experiment says:
//   - at most MAX_REQUESTS requests in all, counted where they are sent;
//   - nothing is started while another fault rule is in force;
//   - every rule ends by itself (its `expires_at`), is removed when the run ends however it ends, and the
//     kill switch is pulled the moment the abort condition is met, on Ctrl-C, and when removal fails.
import { parseArgs } from "node:util";
import { anything, array, int, json, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, map, none, option, some } from "../src/core/option.ts";

const MAX_REQUESTS = 300;
const ACCOUNT = "internal-chaos";

// ---- the experiments, as data --------------------------------------------------------------------------
// `rules`: fault rules as PUT /v1/faults takes them, without `expires_at` (the run sets it from
//   `duration_seconds`) and with ids that begin `chaos-`.
// `scope`: how the load's requests come to carry the rule. `ambient`: the rule's own target (internal-chaos, or
//   everyone for a rule on the flag replicas' reads). `named`: each request names the rule in `X-Fault`.
// `load`: what is sent, how many, how many at once, and how long to pause between rounds.
// `expect`: what every judged request must show, and how many such requests there must be for the verdict
//   to mean anything. `judged`: `armed`, the requests whose answer names the rule in X-Fault-Armed (an isolate
//   that has not read the rule yet is not part of the experiment); `all`, every request of the load, for a
//   fault that is not injected into the request itself.
// `abort_failures`: the abort condition. That many requests answered other than expected: stop, pull the kill switch.
// `settle`: what must be true after the rule is gone.
type Load = Readonly<{ t: "read_issue" | "create_issue" | "read_flags" | "rewrite_flags"; requests: number; at_once: number; pause_ms: number }>;
type Settle = Readonly<{ t: "nothing" }> | Readonly<{ t: "listed"; within_seconds: number }>;
type Experiment = Readonly<{
  name: string;
  hypothesis: string;
  rules: readonly Readonly<Record<string, unknown>>[];
  scope: "ambient" | "named";
  warm_up: number;
  load: Load;
  expect: Readonly<{ judged: "armed" | "all"; statuses: readonly number[]; p99_ms: number; minimum_armed: number; indexed: Option<string> }>;
  abort_failures: number;
  duration_seconds: number;
  settle: Settle;
  needs: string;
}>;
const aimed = { accounts: [ACCOUNT], percentage: 100 };
const REPLICA_READ = { object: "FlagReplicaDO", message_kind: "read" };
const EXPERIMENTS: readonly Experiment[] = [
  {
    name: "entity-read-stall",
    hypothesis: "when the first send of a read to an issue's object never answers, the hedge answers it: every read is a 200, inside the read's bound",
    rules: [{ id: "chaos-entity-read-stall", fault: { t: "stall" }, where: { side: "client", site: "entity", attempt: 1 }, target: aimed, note_code: "chaos_experiment" }],
    scope: "ambient",
    warm_up: 10,
    load: { t: "read_issue", requests: 120, at_once: 4, pause_ms: 100 },
    expect: { judged: "armed", statuses: [200], p99_ms: 1_500, minimum_armed: 30, indexed: none },
    abort_failures: 10,
    duration_seconds: 180,
    settle: { t: "nothing" },
    needs: "hedge_entity_reads on for internal-chaos (the default). Passes when every armed read is a 200 and their p99 is under 1.5 s (hedge at 250 ms, bound 1 s, plus the network).",
  },
  {
    name: "entity-transient",
    hypothesis: "when the first send of a read to an issue's object fails with a retryable error, it is sent again on a fresh stub: every read is a 200",
    rules: [{ id: "chaos-entity-transient", fault: { t: "transient" }, where: { side: "client", site: "entity", attempt: 1 }, target: aimed, note_code: "chaos_experiment" }],
    scope: "ambient",
    warm_up: 10,
    load: { t: "read_issue", requests: 40, at_once: 2, pause_ms: 200 },
    expect: { judged: "armed", statuses: [200], p99_ms: 1_500, minimum_armed: 10, indexed: none },
    abort_failures: 8,
    duration_seconds: 120,
    settle: { t: "nothing" },
    needs: "the retry of a failed entity send (src/rpc.ts `attempted`: one more send, on a fresh stub, after a backoff of 0 to 100 ms, inside the read's 1 s bound). Passes when every armed read is a 200 and their p99 is under 1.5 s. Before the retry existed (2026-12-06) this ended ABORTED with 8 of 8 armed reads 503; a run that ends that way again means the retry is gone or the deploy predates it.",
  },
  {
    name: "shard-put-stall",
    hypothesis: "when the index put of a create never answers, the create is still a 201, says X-Indexed: false after the awaited wait, and the issue is in the list once the retry has run",
    rules: [{ id: "chaos-shard-put-stall", fault: { t: "stall" }, where: { side: "client", site: "shard.put" }, target: aimed, note_code: "chaos_experiment" }],
    scope: "ambient",
    warm_up: 4,
    load: { t: "create_issue", requests: 20, at_once: 2, pause_ms: 200 },
    expect: { judged: "armed", statuses: [201], p99_ms: 2_500, minimum_armed: 8, indexed: some("false") },
    abort_failures: 5,
    duration_seconds: 120,
    settle: { t: "listed", within_seconds: 90 },
    needs: "the rule carried into the issue's object (the `faults` field of the RPC argument). Passes when every armed create is a 201 with X-Indexed: false under 2.5 s, and all of them are listed within 90 s of the rule being removed (the object's retry alarm).",
  },
  {
    name: "config-read-failure",
    hypothesis: "when every config read through the cache fails, a warm isolate answers from the copy it holds: every read is a 200",
    rules: [{ id: "chaos-config-read-failure", fault: { t: "fatal" }, where: { side: "client", site: "config" }, target: aimed, note_code: "chaos_experiment" }],
    scope: "ambient",
    warm_up: 30,
    load: { t: "read_issue", requests: 100, at_once: 2, pause_ms: 300 },
    expect: { judged: "armed", statuses: [200], p99_ms: 1_500, minimum_armed: 30, indexed: none },
    abort_failures: 10,
    duration_seconds: 180,
    settle: { t: "nothing" },
    needs: "isolates warmed by the 30 requests before the rule. The load lasts 15 s and more, three times the 5 s an isolate keeps a config record without asking again. A request that lands on an isolate that has never read this account's records has no copy to fall back on and is a 503: that is the stated behaviour, and would REFUTE the hypothesis as worded.",
  },
  {
    name: "flags-all-replicas-stalled",
    hypothesis: "when no flag replica answers a read, requests are answered from the flags each isolate last held or the defaults: every read is a 200, and the operator can still remove the rule",
    rules: [{ id: "chaos-flags-all-replicas-stalled", fault: { t: "stall" }, where: { side: "client", ...REPLICA_READ }, target: { accounts: [], percentage: 100 }, widened: true, note_code: "chaos_experiment" }],
    scope: "ambient",
    warm_up: 10,
    load: { t: "read_issue", requests: 100, at_once: 2, pause_ms: 700 },
    expect: { judged: "all", statuses: [200], p99_ms: 1_500, minimum_armed: 100, indexed: none },
    abort_failures: 10,
    duration_seconds: 180,
    settle: { t: "nothing" },
    needs: "WIDENED: the rule names no account, because the read it breaks is made for no account. It is armed for every request of every account for as long as it stands (`fault.armed` on their wide events) and injects only into the ruleset route's reads of the replicas. The load lasts 35 s and more, past the 25 s an isolate trusts its copy. Every request of the load is judged, armed or not: a gateway isolate whose copy of the record has gone stale arms nothing, and is exactly the case under test. Passes when all 100 reads are a 200 and the rule is removed by the ordinary write at the end.",
  },
  {
    name: "flags-replica-unsupported",
    hypothesis: "when one flag replica answers a read as a build that does not know the message, the operator's read of the flags is answered by the other two: every read is a 200",
    rules: [{ id: "chaos-flags-replica-unsupported", fault: { t: "unsupported" }, where: { side: "server", site: "flags.replica.1", ...REPLICA_READ }, target: aimed, note_code: "chaos_experiment" }],
    scope: "named",
    warm_up: 3,
    load: { t: "read_flags", requests: 30, at_once: 1, pause_ms: 1_000 },
    expect: { judged: "armed", statuses: [200], p99_ms: 1_500, minimum_armed: 8, indexed: none },
    abort_failures: 5,
    duration_seconds: 120,
    settle: { t: "nothing" },
    needs: "step 1 deployed on every replica (the fault travels in the call's envelope). The requests are the operator's own GET /v1/flags, each naming the rule in X-Fault: no customer request is touched.",
  },
  {
    name: "flags-write-reply-lost",
    hypothesis: "when every replica's reply to the first `accept` of a flags write is lost after the replica has acted on it, the write is sent again and is made exactly once: a 200, and the version one more than before",
    rules: [{ id: "chaos-flags-write-reply-lost", fault: { t: "reply_lost" }, where: { side: "server", object: "FlagReplicaDO", message_kind: "accept", attempt: 1 }, target: aimed, note_code: "chaos_experiment" }],
    scope: "named",
    warm_up: 0,
    load: { t: "rewrite_flags", requests: 6, at_once: 1, pause_ms: 5_000 },
    expect: { judged: "armed", statuses: [200], p99_ms: 2_500, minimum_armed: 2, indexed: none },
    abort_failures: 3,
    duration_seconds: 120,
    settle: { t: "nothing" },
    needs: "nobody else writing the flags meanwhile. Each request reads the flags and writes the SAME flags back on the version read, naming the rule in X-Fault; it changes no flag and moves the version on by one. Passes when every armed write is a 200 whose version is exactly one more than the one it read.",
  },
];

// ---- the deploy -----------------------------------------------------------------------------------------
const given = parseArgs({ options: { list: { type: "boolean", default: false }, kill: { type: "boolean", default: false }, run: { type: "string", default: "" }, base: { type: "string", default: "" } } }).values;
const base = given.base === "" ? getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787") : given.base;
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");
const run_id = `chaos-${Date.now().toString(36)}`;
const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

type Got = Readonly<{ status: number; body: Option<unknown>; armed: readonly string[]; indexed: string; etag: string; ms: number }>;
type Asked = Readonly<{ token: string; method: string; path: string; body: Option<unknown>; headers: Readonly<Record<string, string>> }>;
const budget = { sent: 0 };
// The one place a request is sent from, so the one place they are counted. Past the budget nothing more is
// sent: the request is answered here as status 0, which no experiment expects.
const NOT_SENT: Got = { status: 0, body: none, armed: [], indexed: "", etag: "", ms: 0 };
const call = async ({ token, method, path, body, headers }: Asked): Promise<Got> => {
  const within = budget.sent < MAX_REQUESTS;
  budget.sent += within ? 1 : 0;
  const started = performance.now();
  const init = { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, signal: AbortSignal.timeout(15_000) };
  const answered = within ? await fetch(`${base}${path}`, body.t === "some" ? { ...init, body: JSON.stringify(body.value) } : init).then(async (res) => some({ res, text: await res.text() }), () => none) : none;
  const header = (name: string): string => getOr(andThen(answered, (a) => option(a.res.headers.get(name))), "");
  return answered.t === "none"
    ? NOT_SENT
    : { status: answered.value.res.status, body: json(answered.value.text), armed: header("x-fault-armed").split(",").filter((id) => id !== ""), indexed: header("x-indexed"), etag: header("etag"), ms: Math.round(performance.now() - started) };
};
const operator = ({ method, path, body, headers }: Omit<Asked, "token">): Promise<Got> => call({ token: magic, method, path, body, headers });

// ---- the rules -----------------------------------------------------------------------------------------
type Held = Readonly<{ version: number; faults: readonly unknown[]; ids: readonly string[]; injection: string }>;
const heldOf = (got: Got): Option<Held> =>
  map(andThen(got.body, object({ version: int, faults: array(anything), injection: str })), (b) => ({ ...b, ids: b.faults.map((fault) => getOr(map(object({ id: str })(fault), (rule) => rule.id), "")) }));
const held = async (): Promise<Option<Held>> => heldOf(await operator({ method: "GET", path: "/v1/faults", body: none, headers: {} }));
const replace = ({ version, faults }: Readonly<{ version: number; faults: readonly unknown[] }>): Promise<Got> => operator({ method: "PUT", path: "/v1/faults", body: some({ faults }), headers: { "if-match": `"${version}"` } });
// The kill switch. Sent up to three times: it is safe to send again.
const kill = async (tries: number = 1): Promise<boolean> => {
  const got = await fetch(`${base}/v1/faults`, { method: "DELETE", headers: { authorization: `Bearer ${magic}` }, signal: AbortSignal.timeout(15_000) }).then((res) => res.status, () => 0);
  console.log(`     kill switch: DELETE /v1/faults answered ${got}`);
  return got === 200 ? true : tries >= 3 ? false : pause(1_000).then(() => kill(tries + 1));
};
// Remove this run's rules and leave any other as it is. Twice at most (another writer may have moved the
// version on); then the kill switch.
const remove = async ({ ids, tries }: Readonly<{ ids: readonly string[]; tries: number }>): Promise<boolean> => {
  const now = await held();
  const mine = (fault: unknown): boolean => ids.includes(getOr(map(object({ id: str })(fault), (rule) => rule.id), ""));
  const written = now.t === "some" && now.value.faults.some(mine) ? (await replace({ version: now.value.version, faults: now.value.faults.filter((fault) => !mine(fault)) })).status : now.t === "some" ? 200 : 0;
  return written === 200 ? true : tries >= 2 ? kill() : remove({ ids, tries: tries + 1 });
};

// ---- the load -------------------------------------------------------------------------------------------
type World = Readonly<{ token: string; namespace: string; issue: string }>;
type Sample = Readonly<{ got: Got; expected: boolean; key: string }>;
const versionOf = (got: Got): number => getOr(map(andThen(got.body, object({ version: int })), (b) => b.version), -1);
// One request of the load. `named`: the rule each request names, for an experiment that names it.
const one = async ({ experiment, world, named, index }: Readonly<{ experiment: Experiment; world: World; named: Readonly<Record<string, string>>; index: number }>): Promise<Sample> => {
  // Every request has its own key: the requests before the rule and the requests under it never share one
  // (they did, and the first creates under a rule were answered as replays of the ones before it).
  const key = `${experiment.load.t}-${crypto.randomUUID().slice(0, 8)}-${index}`;
  const within = (got: Got): boolean => experiment.expect.statuses.includes(got.status);
  switch (experiment.load.t) {
    case "read_issue": {
      const got = await call({ token: world.token, method: "GET", path: world.issue, body: none, headers: named });
      return { got, expected: within(got), key };
    }
    case "create_issue": {
      const got = await call({ token: world.token, method: "PUT", path: `${world.namespace}/issues/${key}`, body: some({ title: key }), headers: { "idempotency-key": key, ...named } });
      return { got, expected: within(got), key };
    }
    case "read_flags": {
      const got = await operator({ method: "GET", path: "/v1/flags", body: none, headers: named });
      return { got, expected: within(got), key };
    }
    case "rewrite_flags": {
      const before = await operator({ method: "GET", path: "/v1/flags", body: none, headers: {} });
      const flags = getOr(map(andThen(before.body, object({ flags: anything })), (b) => b.flags), {});
      const got = before.status === 200 ? await operator({ method: "PUT", path: "/v1/flags", body: some({ flags }), headers: { "if-match": `"${versionOf(before)}"`, ...named } }) : before;
      return { got, expected: within(got) && versionOf(got) === versionOf(before) + 1, key };
    }
  }
};
// Rounds of `at_once` requests, until all are sent or the abort condition is met.
type Driven = Readonly<{ samples: readonly Sample[]; aborted: boolean }>;
const drive = async ({ experiment, world, named, count, sent }: Readonly<{ experiment: Experiment; world: World; named: Readonly<Record<string, string>>; count: number; sent: readonly Sample[] }>): Promise<Driven> => {
  const failures = sent.filter((sample) => !sample.expected).length;
  const round = Math.min(experiment.load.at_once, count - sent.length);
  const more = failures < experiment.abort_failures && round > 0;
  const next = more ? await Promise.all(Array.from({ length: round }, (_, offset) => one({ experiment, world, named, index: sent.length + offset }))) : [];
  await pause(more ? experiment.load.pause_ms : 0);
  return more ? drive({ experiment, world, named, count, sent: [...sent, ...next] }) : { samples: sent, aborted: failures >= experiment.abort_failures };
};
// Ask until `wanted` holds three times running, every two seconds, twenty times at most.
const until = async ({ ask, wanted, streak, asks }: Readonly<{ ask: () => Promise<Got>; wanted: (got: Got) => boolean; streak: number; asks: number }>): Promise<boolean> => {
  const now = wanted(await ask()) ? streak + 1 : 0;
  const again = now < 3 && asks < 20;
  await pause(again ? 2_000 : 0);
  return again ? until({ ask, wanted, streak: now, asks: asks + 1 }) : now >= 3;
};
const p99 = (values: readonly number[]): number => getOr(head(values.toSorted((a, b) => b - a).slice(Math.floor(values.length / 100))), 0);
const statuses = (samples: readonly Sample[]): string => [...Map.groupBy(samples, (sample) => sample.got.status)].map(([status, of]) => `${status}=${of.length}`).join(" ");

// ---- one run ---------------------------------------------------------------------------------------------
type Verdict = "CONFIRMED" | "REFUTED" | "ABORTED" | "NOT ESTABLISHED";
const said = (verdict: Verdict, why: string): Verdict => {
  console.log(`\n${verdict}: ${why}`);
  return verdict;
};
const listed = async ({ world, keys, within_seconds, asks }: Readonly<{ world: World; keys: readonly string[]; within_seconds: number; asks: number }>): Promise<boolean> => {
  const got = await call({ token: world.token, method: "GET", path: `${world.namespace}/issues?per_page=100`, body: none, headers: {} });
  const have = getOr(map(andThen(got.body, object({ items: array(object({ key: str })) })), (b) => b.items.map((item) => item.key)), []);
  const all = keys.every((key) => have.includes(key));
  const again = !all && asks * 10 < within_seconds;
  await pause(again ? 10_000 : 0);
  return again ? listed({ world, keys, within_seconds, asks: asks + 1 }) : all;
};
const experimentRun = async (experiment: Experiment): Promise<Verdict> => {
  console.log(`${experiment.name} against ${base}\n  hypothesis: ${experiment.hypothesis}\n  needs: ${experiment.needs}\n`);
  const ids = experiment.rules.map((rule) => String(rule["id"]));
  const before = await held();
  const standing = getOr(map(before, (h) => h.ids), []);
  const minted = await operator({ method: "POST", path: "/v1/tokens", body: some({ account_id: ACCOUNT, scope: "*", actions: ["read", "write", "admin", "mint"], ttl_seconds: 900 }), headers: {} });
  const token = getOr(map(andThen(minted.body, object({ token: str })), (b) => b.token), "");
  const world: World = { token, namespace: `/v1/namespaces/${run_id}`, issue: `/v1/namespaces/${run_id}/issues/probe` };
  // A new namespace is usable everywhere within about 10 seconds, not at once: the probe issue is tried until then.
  const probing = async (tries: number): Promise<Got> => {
    const got = await call({ token, method: "PUT", path: world.issue, body: some({ title: "probe" }), headers: { "idempotency-key": run_id } });
    return got.status === 201 || got.status === 200 || tries <= 1 ? got : (await pause(2_000), probing(tries - 1));
  };
  const made = token === "" ? [] : [await call({ token, method: "PUT", path: world.namespace, body: none, headers: { "idempotency-key": run_id } }), await probing(8)];
  const ready = before.t === "some" && before.value.injection === "by_rule" && standing.length === 0 && made.length === 2 && made.every((got) => got.status === 201 || got.status === 200);
  const refusal =
    before.t === "none"
      ? "GET /v1/faults did not answer 200 with the rules (is MAGIC_TOKEN set, and step 2 deployed?)"
      : before.value.injection !== "by_rule"
        ? "this deploy has FAULT_INJECTION=off: nothing would be injected"
        : standing.length > 0
          ? `fault rules are already in force (${standing.join(", ")}): wait for them to end, or run --kill`
          : "the account, namespace or issue for the load could not be made";
  // Nothing is written before this point; everything after it ends in `remove`.
  const outcome = async (): Promise<Verdict> => {
    const named: Readonly<Record<string, string>> = experiment.scope === "named" ? { "x-fault": getOr(head(ids), "") } : {};
    const warm = await drive({ experiment: { ...experiment, expect: { ...experiment.expect, statuses: [200, 201] } }, world, named: {}, count: experiment.warm_up, sent: [] });
    console.log(`  before the rule: ${warm.samples.length} requests, ${statuses(warm.samples)}, p99 ${p99(warm.samples.map((sample) => sample.got.ms))} ms`);
    const expires_at = new Date(Date.now() + experiment.duration_seconds * 1_000).toISOString();
    const written = await replace({ version: getOr(map(before, (h) => h.version), -1), faults: experiment.rules.map((rule) => ({ ...rule, expires_at })) });
    console.log(`  rule written: PUT /v1/faults answered ${written.status}, version ${versionOf(written)}, ends by itself at ${expires_at}`);
    // An isolate acts on a rule once it has read the record again, 25 s at most after the write.
    const probe = (): Promise<Got> => (experiment.scope === "named" ? operator({ method: "GET", path: "/v1/flags", body: none, headers: named }) : call({ token, method: "GET", path: world.issue, body: none, headers: {} }));
    const armed = written.status === 200 && (await until({ ask: probe, wanted: (got) => ids.some((id) => got.armed.includes(id)), streak: 0, asks: 1 }));
    console.log(`  rule in force on the isolates asked: ${armed}`);
    const driven = armed ? await drive({ experiment, world, named, count: experiment.load.requests, sent: [] }) : { samples: [], aborted: false };
    const hit = experiment.expect.judged === "all" ? driven.samples : driven.samples.filter((sample) => ids.some((id) => sample.got.armed.includes(id)));
    const wrong = hit.filter((sample) => !sample.expected || !getOr(map(experiment.expect.indexed, (indexed) => sample.got.indexed === indexed), true));
    const slow = p99(hit.map((sample) => sample.got.ms));
    console.log(`  with the rule: ${driven.samples.length} requests, ${statuses(driven.samples)}; judged (${experiment.expect.judged}) ${hit.length}: ${statuses(hit)}, p99 ${slow} ms, not as expected ${wrong.length}`);
    // The abort condition: the kill switch, at once. Otherwise the rule is removed by an ordinary write.
    const cleared = driven.aborted ? await kill() : await remove({ ids, tries: 1 });
    const after = await held();
    const gone = cleared && getOr(map(after, (h) => !h.ids.some((id) => ids.includes(id))), false);
    console.log(`  rule removed: ${gone}${driven.aborted ? " (by the kill switch)" : ""}`);
    const quiet = gone && (await until({ ask: () => call({ token, method: "GET", path: world.issue, body: none, headers: {} }), wanted: (got) => got.status === 200 && got.armed.length === 0, streak: 0, asks: 1 }));
    console.log(`  requests clean again: ${quiet}`);
    const settled = experiment.settle.t === "nothing" || (quiet && (await listed({ world, keys: hit.map((sample) => sample.key), within_seconds: experiment.settle.within_seconds, asks: 1 })));
    console.log(experiment.settle.t === "nothing" ? "" : `  every armed create listed within ${experiment.settle.within_seconds} s: ${settled}`);
    return written.status !== 200
      ? said("NOT ESTABLISHED", `the rule was not written (${written.status})`)
      : !armed
        ? said("NOT ESTABLISHED", "the rule was written and no request was armed with it within 40 s")
        : driven.aborted
          ? said("ABORTED", `${experiment.abort_failures} requests answered other than expected (${statuses(driven.samples)}): the kill switch was pulled. The hypothesis does not hold`)
          : budget.sent >= MAX_REQUESTS
            ? said("NOT ESTABLISHED", `the run reached its ${MAX_REQUESTS} requests before it was done`)
            : hit.length < experiment.expect.minimum_armed
              ? said("NOT ESTABLISHED", `only ${hit.length} requests could be judged, fewer than the ${experiment.expect.minimum_armed} the verdict needs`)
              : wrong.length > 0
                ? said("REFUTED", `${wrong.length} of ${hit.length} judged requests were not as expected (${statuses(wrong)})`)
                : slow > experiment.expect.p99_ms
                  ? said("REFUTED", `every judged request answered as expected, but their p99 was ${slow} ms, over ${experiment.expect.p99_ms} ms`)
                  : !gone || !quiet
                    ? said("NOT ESTABLISHED", "the hypothesis held, but the rule could not be shown to be gone: run --kill")
                    : !settled
                      ? said("REFUTED", "the judged requests answered as expected, but what they wrote was not all listed in time")
                      : said("CONFIRMED", `${hit.length} judged requests (${experiment.expect.judged}), all as expected, p99 ${slow} ms`);
  };
  const verdict = ready ? await outcome().catch(async (e: unknown) => ((await kill()) ? said("NOT ESTABLISHED", `the run failed (${e instanceof Error ? e.name : "error"}); the rules were cleared by the kill switch`) : said("NOT ESTABLISHED", "the run failed AND the kill switch did not answer: run --kill"))) : said("NOT ESTABLISHED", refusal);
  console.log(`requests sent: ${budget.sent} of at most ${MAX_REQUESTS}`);
  return verdict;
};

// Ctrl-C: the kill switch, then out.
process.on("SIGINT", () => void kill().then(() => process.exit(1)));

const chosen = option(EXPERIMENTS.find((experiment) => experiment.name === given.run));
const listing = (): boolean => {
  EXPERIMENTS.forEach((experiment) => console.log(`${experiment.name}\n  hypothesis: ${experiment.hypothesis}\n  load: ${experiment.load.requests} x ${experiment.load.t} (${experiment.scope}), abort at ${experiment.abort_failures} failures, rule ends after ${experiment.duration_seconds} s\n  needs: ${experiment.needs}\n`));
  return true;
};
const done = magic === "" && !given.list ? said("NOT ESTABLISHED", "MAGIC_TOKEN is not set (node --env-file=.env bin/chaos.ts ...)") === "CONFIRMED" : given.kill ? await kill() : chosen.t === "some" ? (await experimentRun(chosen.value)) === "CONFIRMED" : listing() && (given.list || given.run === "");
process.exit(done ? 0 : 1);
