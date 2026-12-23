// Release a new Worker version in stages, and put the previous one back by itself when a stage fails.
//   node --env-file=.env bin/release.ts --message <text> --secrets-file <path>
//   options: --canary-percent <n> (10)   --canary-watch-seconds <n> (60)   --full-watch-seconds <n> (45)
//            --gate-requests <n> (3000)  how many requests each of the gate's three measurements sends
// bin/ship.sh runs it after the gates. docs/internals.md "Deploying" says what each stage proves, and why.
//
//   upload   `cf workers versions create`: the new version exists and serves nothing.
//   dark     deployment: new 0%, previous 100%. No request reaches the new version unless it asks for it with
//            Cloudflare-Workers-Version-Overrides, and every Durable Object stays on the previous version (an
//            object is given a version by the percentages). bin/smoke.ts runs pinned to the new version: the
//            new gateway against the objects that are out there, the skew bin/rpc-lock.ts guards. Then the
//            previous version is measured (bin/gate.ts): the baseline the next two stages are held to.
//   canary   deployment: new N%, previous the rest. N% of requests, and N% of objects, run the new version.
//            The smoke again, pinned, then a watch of the new version's own answers (the `build` field of its
//            `gateway` wide events in Workers Observability) for a bounded window. The gate: the same requests,
//            pinned to the new version, may not fail more or be slower than the baseline.
//   full     deployment: new 100%. The smoke unpinned, a shorter watch, and the gate once more: only now does
//            every object run the new version too.
// A stage fails when its deployment is refused, the version does not answer within SERVED_MS, the smoke fails
// twice, the watch sees too many server errors (`breached`), or the gate finds it worse (bin/gate.ts `worse`). Then: a deployment of the previous version at
// 100%, said loudly, and a non-zero exit. Every call to `cf` and every request is bounded, and so is every wait.
import { spawnSync } from "node:child_process";
import { array, json, maybe, num, object, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, head, map, match, none, option, some } from "../src/core/option.ts";
import type { Result } from "../src/core/types.ts";
import { err, ok } from "../src/core/types.ts";
import { deployment } from "../ops/deployment.ts";
import type { Sample } from "./gate.ts";
import { REQUESTS, described, measured, tokenFor, worse } from "./gate.ts";
import { network } from "./transfer.ts";

const WORKER = deployment(process.env).worker;
const CF_MS = 120_000; // one call to `cf` (an upload builds and sends the bundle: about 20 s when measured)
const SMOKE_MS = 240_000; // one smoke run (about 50 requests, each bounded at 15 s by bin/smoke.ts)
const SERVED_MS = 90_000; // until a deployment change is seen from here
const REQUEST_MS = 5_000;
const SERVED_IN_A_ROW = 3;
const POLL_MS = 3_000;
const WATCH_EVERY_MS = 15_000;
const QUERY_MARGIN_MS = 60_000; // the watch counts from a minute before the upload

const argv = process.argv.slice(2);
const argument = (name: string): Option<string> => (argv.includes(`--${name}`) ? option(argv[argv.indexOf(`--${name}`) + 1]) : none);
const number = ({ name, fallback }: Readonly<{ name: string; fallback: number }>): number => getOr(map(argument(name), Number), fallback);
const message = getOr(argument("message"), "release");
const secretsFile = argument("secrets-file");
const canaryPercent = number({ name: "canary-percent", fallback: 10 });
const canaryWatchMs = number({ name: "canary-watch-seconds", fallback: 60 }) * 1_000;
const fullWatchMs = number({ name: "full-watch-seconds", fallback: 45 }) * 1_000;
const gateRequests = number({ name: "gate-requests", fallback: REQUESTS });
const base = getOr(option(process.env["ISSUES_URL"]), "http://localhost:8787");
const magic = getOr(option(process.env["MAGIC_TOKEN"]), "");

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const clock = (): string => new Date().toISOString().slice(11, 19);
const say = (text: string): void => console.log(`release ${clock()} ${text}`);

// ---- cf -----------------------------------------------------------------------------------------------------
// `cf` writes its JSON to stdout and everything else (`result_info:`, progress) to stderr. `read`: what to keep.
type Read = "stdout" | "both";
const cf = ({ args, read }: Readonly<{ args: readonly string[]; read: Read }>): Result<string, string> => {
  const ran = spawnSync("pnpm", ["exec", "cf", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: CF_MS });
  const out = getOr(option(ran.stdout), "");
  const said = `${out}\n${getOr(option(ran.stderr), "")}`;
  return ran.status === 0 ? ok(read === "stdout" ? out : said) : err(ran.signal === "SIGTERM" ? `cf ${args.slice(0, 3).join(" ")} did not finish within ${CF_MS / 1000} s` : `cf ${args.slice(0, 3).join(" ")} failed: ${said.trim().split("\n").slice(-6).join(" | ")}`);
};

type Share = Readonly<{ version_id: string; percentage: number }>;
const deploymentsOf = object({ deployments: array(object({ id: str, versions: array(object({ version_id: str, percentage: num })) })) });

// The live deployment's versions.
const live = (): Result<readonly Share[], string> => {
  const listed = cf({ args: ["workers", "deployments", "list", "--worker", WORKER, "--per-page", "1"], read: "stdout" });
  const versions = listed.t === "ok" ? map(andThen(andThen(json(listed.value), deploymentsOf), (d) => head(d.deployments)), (d) => d.versions) : none;
  return listed.t === "err" ? listed : match<readonly Share[], Result<readonly Share[], string>>(versions, { some: (v) => ok(v), none: () => err("the deployment list did not decode") });
};

// The version serving all traffic now. A split means an earlier release did not finish: nothing is changed.
const serving = (): Result<string, string> => {
  const versions = live();
  const whole = versions.t === "ok" && versions.value.length === 1 ? head(versions.value.filter((v) => v.percentage === 100)) : none;
  return versions.t === "err"
    ? versions
    : match<Share, Result<string, string>>(whole, {
        some: (v) => ok(v.version_id),
        none: () => err(`the current deployment is not one version at 100% (${JSON.stringify(versions.value)}): finish or undo it first`),
      });
};

// Another deploy while a release runs (on 2026-12-09 a session shipped with the old bin/ship.sh during this
// script's canary stage, and the full stage then replaced its version): the release stops where it is, and
// does not roll back over it either. The check runs before each deployment this script makes.
type Failure = Readonly<{ t: "failed"; reason: string }> | Readonly<{ t: "interrupted"; reason: string }>;
const alone = ({ version, previous }: Readonly<{ version: string; previous: string }>): Result<string, Failure> => {
  const versions = live();
  const foreign = versions.t === "ok" ? versions.value.filter((v) => v.version_id !== version && v.version_id !== previous) : [];
  return versions.t === "err"
    ? err({ t: "failed", reason: versions.error })
    : foreign.length > 0
      ? err({ t: "interrupted", reason: `someone else deployed ${foreign.map((v) => `${v.version_id} at ${v.percentage}%`).join(", ")} while this release ran` })
      : ok("no other deploy since this release began");
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const upload = (): Result<string, string> => {
  const created = cf({ args: ["workers", "versions", "create", "--message", message, ...getOr(map(secretsFile, (file) => ["--secrets-file", file]), [])], read: "both" });
  switch (created.t) {
    case "err":
      return created;
    case "ok": {
      const line = head(created.value.split("\n").filter((l) => /version/i.test(l) && UUID.test(l)));
      const id = andThen(andThen(line, (l) => option(l.match(UUID))), (found) => option(found[0]));
      // The id is read from text meant for people, so the platform must confirm it before anything uses it.
      const confirmed = andThen(id, (v) => (cf({ args: ["workers", "versions", "get", v, "--worker", WORKER], read: "stdout" }).t === "ok" ? some(v) : none));
      return match<string, Result<string, string>>(confirmed, { some: (v) => ok(v), none: () => err(`no version id in the upload's output: ${created.value.trim().split("\n").slice(-6).join(" | ")}`) });
    }
  }
};

type Mode = "deferred" | "immediate";
const deploy = ({ shares, mode }: Readonly<{ shares: readonly Share[]; mode: Mode }>): Result<string, string> => {
  const done = cf({ args: ["workers", "deployments", "create", "--worker", WORKER, "--strategy", "percentage", "--versions", JSON.stringify(shares), "--durable-objects-code-update-mode", mode], read: "stdout" });
  return done.t === "ok" ? ok(shares.map((s) => `${s.version_id.slice(0, 8)} ${s.percentage}%`).join(", ")) : done;
};

// ---- what answers ---------------------------------------------------------------------------------------------
// The build that answers one request, pinned or not. An operator's token on an endpoint that needs an account's is
// refused before anything is touched, and an operator is told the build (a customer never is).
const overriding = (id: string): Readonly<Record<string, string>> => ({ "cloudflare-workers-version-overrides": `${WORKER}="${id}"` });
const answeredBy = async (pinned: Option<string>): Promise<string> => {
  const headers = { authorization: `Bearer ${magic}`, ...getOr(map(pinned, overriding), {}) };
  const res = await fetch(`${base}/v1/namespaces`, { headers, signal: AbortSignal.timeout(REQUEST_MS) }).catch(() => new Response("", { status: 599 }));
  await res.text().catch(() => "");
  return getOr(option(res.headers.get("x-build")), "");
};

type Wanted = Readonly<{ t: "pinned"; version: string }> | Readonly<{ t: "all"; version: string }> | Readonly<{ t: "not"; version: string }>;
// Three answers in a row from the version (pinned to it, or not), or from anything else: an override is ignored
// where the deployment has not arrived yet (measured on 2026-12-09: one pinned answer came from the old version
// after the first pinned answer had come from the new one).
const served = async ({ wanted, deadline, run }: Readonly<{ wanted: Wanted; deadline: number; run: number }>): Promise<boolean> => {
  const pinned = wanted.t === "pinned" ? some(wanted.version) : none;
  const build = await answeredBy(pinned);
  const good = wanted.t === "not" ? build !== wanted.version : build === wanted.version;
  const needed = SERVED_IN_A_ROW;
  const streak = good ? run + 1 : 0;
  const waiting = streak < needed && Date.now() < deadline;
  await pause(waiting ? POLL_MS : 0);
  return waiting ? served({ wanted, deadline, run: streak }) : streak >= needed;
};
const seen = async (wanted: Wanted): Promise<Result<string, string>> => {
  const started = Date.now();
  const got = await served({ wanted, deadline: started + SERVED_MS, run: 0 });
  return got ? ok(`${wanted.t} ${wanted.version.slice(0, 8)} seen after ${Math.round((Date.now() - started) / 1000)} s`) : err(`${wanted.t} ${wanted.version.slice(0, 8)} not seen within ${SERVED_MS / 1000} s`);
};

// ---- smoke --------------------------------------------------------------------------------------------------
// Up to two runs: a real fault fails both. A run pinned to a version fails any answer from another.
const smoke = async ({ pinned, attempt }: Readonly<{ pinned: Option<string>; attempt: number }>): Promise<Result<string, string>> => {
  const ran = spawnSync("node", ["--env-file=.env", "bin/smoke.ts", ...getOr(map(pinned, (id) => ["--version", id]), [])], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: SMOKE_MS });
  const lines = getOr(option(ran.stdout), "").trim().split("\n");
  const failed = lines.filter((l) => l.startsWith("FAIL "));
  console.log([...failed.slice(0, 8), ...lines.slice(-1)].map((l) => `    ${l}`).join("\n"));
  const passed = ran.status === 0;
  await pause(passed || attempt >= 2 ? 0 : 5_000);
  return passed ? ok(`smoke passed (run ${attempt})`) : attempt >= 2 ? err(`smoke failed twice (${failed.length} failed calls in the second run${ran.signal === "SIGTERM" ? `, cut at ${SMOKE_MS / 1000} s` : ""})`) : smoke({ pinned, attempt: attempt + 1 });
};

// ---- watch: the new version's own answers, from its `gateway` wide events ------------------------------------
type Counts = Readonly<{ requests: number; unavailable: number; broken: number }>;
const resultOf = object({ calculations: array(object({ aggregates: array(object({ groupKey: maybe(str), value: num })) })) });
const filter = ({ key, operation, type, value }: Readonly<{ key: string; operation: string; type: string; value: string }>): Readonly<Record<string, string>> => ({ key, operation, type, value });
const counts = ({ version, since }: Readonly<{ version: string; since: number }>): Result<Counts, string> => {
  const body = {
    queryId: "adhoc",
    timeframe: { from: since - QUERY_MARGIN_MS, to: Date.now() },
    view: "calculations",
    limit: 100,
    parameters: {
      filters: [
        filter({ key: "$metadata.service", operation: "eq", type: "string", value: WORKER }),
        filter({ key: "$metadata.type", operation: "eq", type: "string", value: "span" }),
        filter({ key: "build", operation: "eq", type: "string", value: version }),
        { key: "status", operation: "exists", type: "number" },
      ],
      calculations: [{ operator: "count", alias: "n" }],
      groupBys: [{ type: "number", value: "status" }],
    },
  };
  const queried = cf({ args: ["o11y", "telemetry", "query", "--body", JSON.stringify(body)], read: "stdout" });
  switch (queried.t) {
    case "err":
      return queried;
    case "ok": {
      const byStatus = getOr(
        map(andThen(json(queried.value), resultOf), (r) => r.calculations.flatMap((c) => c.aggregates.map((a) => ({ status: getOr(andThen(a.groupKey, (k) => option(Number(k))), 0), n: a.value })))),
        [],
      );
      const sum = (chosen: (status: number) => boolean): number => byStatus.filter((s) => chosen(s.status)).reduce((total, s) => total + s.n, 0);
      return ok({ requests: sum(() => true), unavailable: sum((s) => s === 503), broken: sum((s) => s >= 500 && s !== 503) });
    }
  }
};
// The threshold. Any 5xx but a 503 is a bug (docs/internals.md "Reliability"), so one is enough. A 503 is a bound
// that expired; one in a small sample is the platform's background (a 2 s Durable Object stall, notebook
// 2026-12-08 22:00), so 503s break the threshold at 2 or more and above 1% of the version's requests.
const breached = (c: Counts): Option<string> =>
  c.broken > 0 ? some(`${c.broken} answers 5xx other than 503`) : c.unavailable >= 2 && c.unavailable > c.requests / 100 ? some(`${c.unavailable} answers 503 of ${c.requests}`) : none;

const watch = async ({ version, since, until, polls }: Readonly<{ version: string; since: number; until: number; polls: number }>): Promise<Result<string, string>> => {
  const now = counts({ version, since });
  const verdict: Result<Option<string>, string> = now.t === "ok" ? ok(breached(now.value)) : polls > 0 ? ok(none) : now;
  const line = now.t === "ok" ? `${now.value.requests} answers, ${now.value.unavailable} 503, ${now.value.broken} other 5xx` : now.error;
  say(`  watch ${version.slice(0, 8)}: ${line}`);
  const again = verdict.t === "ok" && verdict.value.t === "none" && Date.now() < until;
  await pause(again ? Math.min(WATCH_EVERY_MS, Math.max(0, until - Date.now())) : 0);
  return again
    ? watch({ version, since, until, polls: polls + (now.t === "ok" ? 1 : 0) })
    : verdict.t === "err"
      ? err(`the watch could not read the version's answers: ${verdict.error}`)
      : match(verdict.value, { some: (why) => err(`error threshold broken: ${why}`), none: () => (polls + (now.t === "ok" ? 1 : 0) > 0 ? ok(`watch clean: ${line}`) : err("the watch never read the version's answers")) });
};

// ---- the gate: the new version against the one before it (bin/gate.ts) ----------------------------------------
const baseline: { samples: readonly Sample[] } = { samples: [] };
const measure = async (version: string): Promise<Result<readonly Sample[], string>> => {
  const token = await tokenFor({ send: network, base, magic });
  const got: Result<readonly Sample[], string> =
    token.t === "some"
      ? await measured({ target: { send: network, base, headers: { authorization: `Bearer ${token.value}`, ...overriding(version) }, build: version }, run: crypto.randomUUID().slice(0, 8), requests: gateRequests, at_once: 16 })
      : err("the gate could not mint its token");
  say(`  measured ${version.slice(0, 8)}: ${got.t === "ok" ? described(got.value) : got.error}`);
  return got;
};
const before = async (previous: string): Promise<Result<string, string>> => {
  const got = await measure(previous);
  baseline.samples = got.t === "ok" ? got.value : [];
  return got.t === "ok" ? ok("baseline taken") : got;
};
const gate = async (version: string): Promise<Result<string, string>> => {
  const got = await measure(version);
  const reasons = got.t === "ok" ? worse({ before: baseline.samples, now: got.value, least: gateRequests }) : [got.error];
  return reasons.length === 0 ? ok("no worse than the version before it") : err(`worse than the version before it: ${reasons.join("; ")}`);
};

// ---- the stages ---------------------------------------------------------------------------------------------
type Stage = "dark" | "canary" | "full";
type Check = () => Promise<Result<string, Failure>>;
const failing = (result: Result<string, string>): Result<string, Failure> => (result.t === "ok" ? result : err({ t: "failed", reason: result.error }));
const step =
  (run: () => Result<string, string> | Promise<Result<string, string>>): Check =>
  async () =>
    failing(await run());
const steps = async (checks: readonly Check[]): Promise<Result<string, Failure>> => {
  const [first, ...rest] = checks;
  const done = await getOr(map(option(first), (check) => check()), Promise.resolve(ok("")));
  say(`  ${done.t === "ok" ? done.value : `${done.error.t.toUpperCase()}: ${done.error.reason}`}`);
  return done.t === "err" || rest.length === 0 ? done : steps(rest);
};

const stage = ({ name, version, previous, since }: Readonly<{ name: Stage; version: string; previous: string; since: number }>): Promise<Result<string, Failure>> => {
  say(`stage ${name}`);
  const unchanged: Check = () => Promise.resolve(alone({ version, previous }));
  switch (name) {
    case "dark":
      return steps([
        unchanged,
        step(() => deploy({ shares: [{ version_id: version, percentage: 0 }, { version_id: previous, percentage: 100 }], mode: "deferred" })),
        step(() => seen({ t: "pinned", version })),
        step(() => smoke({ pinned: some(version), attempt: 1 })),
        step(() => before(previous)),
      ]);
    case "canary":
      return steps([
        unchanged,
        step(() => deploy({ shares: [{ version_id: version, percentage: canaryPercent }, { version_id: previous, percentage: 100 - canaryPercent }], mode: "deferred" })),
        step(() => smoke({ pinned: some(version), attempt: 1 })),
        step(() => watch({ version, since, until: Date.now() + canaryWatchMs, polls: 0 })),
        step(() => gate(version)),
      ]);
    case "full":
      return steps([
        unchanged,
        step(() => deploy({ shares: [{ version_id: version, percentage: 100 }], mode: "deferred" })),
        step(() => seen({ t: "all", version })),
        step(() => smoke({ pinned: none, attempt: 1 })),
        step(() => watch({ version, since, until: Date.now() + fullWatchMs, polls: 0 })),
        step(() => gate(version)),
      ]);
  }
};

type Ending =
  | Readonly<{ t: "promoted"; version: string; previous: string }>
  | Readonly<{ t: "not_started"; reason: string }>
  | Readonly<{ t: "rolled_back"; version: string; previous: string; stage: Stage; reason: string }>
  | Readonly<{ t: "rollback_failed"; version: string; previous: string; stage: Stage; reason: string; rollback: string }>
  | Readonly<{ t: "interrupted"; version: string; previous: string; stage: Stage; reason: string }>;

// Back to the previous version at 100%. From the dark stage no object ran the new code, so the default update
// applies; after it, objects on the new version are moved back at once (`immediate`), not up to 300 s later.
const rollBack = async ({ version, previous, stage: failed, reason }: Readonly<{ version: string; previous: string; stage: Stage; reason: string }>): Promise<Ending> => {
  say(`ROLLING BACK to ${previous} (the ${failed} stage failed: ${reason})`);
  const back = await steps([
    () => Promise.resolve(alone({ version, previous })),
    step(() => deploy({ shares: [{ version_id: previous, percentage: 100 }], mode: failed === "dark" ? "deferred" : "immediate" })),
    step(() => seen({ t: "not", version })),
  ]);
  return back.t === "ok"
    ? { t: "rolled_back", version, previous, stage: failed, reason }
    : back.error.t === "interrupted"
      ? { t: "interrupted", version, previous, stage: failed, reason: `${reason}; not rolled back: ${back.error.reason}` }
      : { t: "rollback_failed", version, previous, stage: failed, reason, rollback: back.error.reason };
};

const stages = async ({ version, previous, since, left }: Readonly<{ version: string; previous: string; since: number; left: readonly Stage[] }>): Promise<Ending> => {
  const [name, ...rest] = left;
  const passed = await getOr(map(option(name), (n) => stage({ name: n, version, previous, since })), Promise.resolve(ok("")));
  const failedStage = getOr(option(name), "full");
  return passed.t === "err"
    ? passed.error.t === "interrupted"
      ? { t: "interrupted", version, previous, stage: failedStage, reason: passed.error.reason }
      : rollBack({ version, previous, stage: failedStage, reason: passed.error.reason })
    : rest.length === 0
      ? { t: "promoted", version, previous }
      : stages({ version, previous, since, left: rest });
};

const release = async (): Promise<Ending> => {
  const previous = serving();
  const since = Date.now();
  say(previous.t === "ok" ? `serving ${previous.value}; uploading` : `not started: ${previous.error}`);
  const version = previous.t === "ok" ? upload() : previous;
  say(version.t === "ok" ? `uploaded ${version.value} (serves nothing yet)` : `not started: ${version.error}`);
  return previous.t === "err"
    ? { t: "not_started", reason: previous.error }
    : version.t === "err"
      ? { t: "not_started", reason: version.error }
      : stages({ version: version.value, previous: previous.value, since, left: ["dark", "canary", "full"] });
};

const ending = await release();
const banner = (lines: readonly string[]): string => ["", "#".repeat(100), ...lines.map((l) => `## ${l}`), "#".repeat(100), ""].join("\n");
switch (ending.t) {
  case "promoted":
    say(`PROMOTED ${ending.version} to 100% (was ${ending.previous})`);
    process.exitCode = 0;
    break;
  case "not_started":
    console.error(banner([`RELEASE NOT STARTED: ${ending.reason}`, "Production is unchanged."]));
    process.exitCode = 1;
    break;
  case "rolled_back":
    console.error(banner([`ROLLED BACK: version ${ending.version} failed the ${ending.stage} stage`, ending.reason, `Production is back on ${ending.previous} at 100%.`]));
    process.exitCode = 2;
    break;
  case "rollback_failed":
    console.error(banner([`ROLLBACK FAILED: version ${ending.version} failed the ${ending.stage} stage (${ending.reason})`, `and putting ${ending.previous} back failed: ${ending.rollback}`, "Production may be split. Act now: cf workers deployments list --worker issues"]));
    process.exitCode = 3;
    break;
  case "interrupted":
    console.error(banner([`RELEASE INTERRUPTED in the ${ending.stage} stage: ${ending.reason}`, `Nothing more was deployed. Neither ${ending.version} (new) nor ${ending.previous} (previous) may be what serves now.`, "Look now: cf workers deployments list --worker issues"]));
    process.exitCode = 4;
    break;
}
