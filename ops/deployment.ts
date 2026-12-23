// Where this code is deployed, said once: cloudflare.config.ts declares the Worker from it, and every tool in
// bin that has to name the Worker or its data reads it here. Settings come from the environment (.env).
//
// Two Workers must never share any of these: whoever shares one reads the other's events, spends the other's
// error budget or counts against the other's allowances.
//   ISSUES_WORKER            the Worker's name; its Durable Objects, so all of its data, belong to that name
//   ISSUES_URL               where it answers
//   ISSUES_REQUESTS_DATASET  its Analytics Engine dataset
//   ISSUES_READS_STREAM, ISSUES_EVENTS_STREAM   the ids of its two Pipelines streams
//   ISSUES_EVENTS_BUCKET     the R2 bucket its write events end up in, read by bin/basin.ts and bin/repair.ts
//   ISSUES_RATE_NAMESPACES   the ids of its three rate-limit namespaces: read, write, tight. Bindings with the same id
//                            share counts, across Workers too. Ids in use elsewhere in the account on 2026-12-09:
//                            1001, 7101, 7103, 7301, 7302, 991111
// And who it tells when it is in trouble (src/entry/alerts.ts). Not set: nobody.
//   ALERT_CHANNEL            webhook or pagerduty; needs the secrets ALERT_TARGET and ANALYTICS_TOKEN
import type { Option } from "../src/core/option.ts";
import { getOr } from "../src/core/option.ts";

type Env = Readonly<Record<string, unknown>>;
export type Deployment = Readonly<{ worker: string; url: string; account: string; dataset: string; reads: string; events: string; bucket: string; rates: Readonly<{ read: string; write: string; tight: string }>; alerts: string }>;

// The Worker that was deployed before object names were made of IDs, and what belongs to it. This code cannot
// read its data (every object there has a name this code never makes), and deployed over it would strand all of it.
// Its name may be used again once it is deleted (`nameProblems`); the rest never, because that outlives it.
export const RETIRED = {
  worker: "issues",
  class: "AccountConfigDO", // a Durable Object class it has and this code does not
  dataset: "issues_requests",
  streams: ["24a34d86fe7f478bb212e1065cff3cb0", "7c6fea3d38c347d892dfe751b718c38c"],
  bucket: "issues-events",
  rates: ["4201", "4202", "4203"],
} as const;

export const TRIAL = "issues-prod"; // the throwaway name of bin/trial.sh, and what a tool means when nothing is set
// Not a stream: what the local runtime is given, and what a deploy without the setting is refused for.
const NO_STREAM = "0".repeat(32);

export const deployment = (env: Env): Deployment => {
  const given = (name: string, fallback: string): string => {
    const value = [env[name]].join("");
    return value === "" ? fallback : value;
  };
  const worker = given("ISSUES_WORKER", TRIAL);
  const [read = "", write = "", tight = "", ...more] = given("ISSUES_RATE_NAMESPACES", "4211,4212,4213").split(",");
  return {
    worker,
    url: given("ISSUES_URL", ""),
    account: given("CLOUDFLARE_ACCOUNT_ID", ""),
    dataset: given("ISSUES_REQUESTS_DATASET", `${worker.replaceAll("-", "_")}_requests`),
    reads: given("ISSUES_READS_STREAM", NO_STREAM),
    events: given("ISSUES_EVENTS_STREAM", NO_STREAM),
    bucket: given("ISSUES_EVENTS_BUCKET", `${worker}-events`),
    rates: { read, write, tight: [tight, ...more].join(",") },
    alerts: given("ALERT_CHANNEL", ""),
  };
};

// Why this must not be deployed as it is set. Nothing: it may be.
export const problemsOf = (d: Deployment): readonly string[] => {
  const rates = Object.values(d.rates);
  return [
    ...(/^[a-z][a-z0-9-]{0,62}$/.test(d.worker) ? [] : [`ISSUES_WORKER is "${d.worker}": a Worker's name is lower-case letters, digits and hyphens.`]),
    ...(d.dataset === RETIRED.dataset ? [`ISSUES_REQUESTS_DATASET is "${RETIRED.dataset}", which belongs to the Worker "${RETIRED.worker}".`] : []),
    ...Object.entries({ ISSUES_READS_STREAM: d.reads, ISSUES_EVENTS_STREAM: d.events }).flatMap(([name, id]) => {
      const taken: readonly string[] = RETIRED.streams;
      return id === NO_STREAM || !/^[0-9a-f]{32}$/.test(id) ? [`${name} is not set to a Pipelines stream id.`] : taken.includes(id) ? [`${name} is a stream of the Worker "${RETIRED.worker}".`] : [];
    }),
    ...(d.bucket === RETIRED.bucket ? [`ISSUES_EVENTS_BUCKET is "${RETIRED.bucket}", which belongs to the Worker "${RETIRED.worker}".`] : []),
    ...(d.reads === d.events && d.reads !== NO_STREAM ? ["ISSUES_READS_STREAM and ISSUES_EVENTS_STREAM are the same stream."] : []),
    ...(new Set(rates).size === 3 && rates.every((id) => /^[1-9][0-9]*$/.test(id)) ? [] : ["ISSUES_RATE_NAMESPACES must be three different whole numbers: read, write, tight."]),
    ...rates.filter((id) => RETIRED.rates.some((taken) => taken === id)).map((id) => `ISSUES_RATE_NAMESPACES has ${id}, which belongs to the Worker "${RETIRED.worker}".`),
    ...(["", "webhook", "pagerduty"].includes(d.alerts) ? [] : [`ALERT_CHANNEL is "${d.alerts}": it is webhook, pagerduty, or not set.`]),
    ...(/^[0-9a-f]{32}$/.test(d.account) ? [] : ["CLOUDFLARE_ACCOUNT_ID is not set."]),
    ...(/^https:\/\/[^/]+$/.test(d.url) ? [] : ["ISSUES_URL must be the https origin this Worker answers at, with no path."]),
  ];
};

// ---- the retired Worker's name, used again ------------------------------------------------------------------------
// What is behind a Worker's name is told by its Durable Object namespaces, as Cloudflare lists them: they are where
// its data is, and they go when it is deleted.
export type Held = Readonly<{ script: string; class: string }>;
export const OURS = "PoolDO"; // a class this code has and the retired Worker does not
export const LISTED = 1_000; // asked for in one page (bin/held.ts): an answer this long may have been cut

// Why this must not be deployed under its name. `listed`: every Durable Object namespace of the Cloudflare account,
// none when Cloudflare could not be asked. Only an answer that can be believed says that the name is free.
export const nameProblems = ({ worker, listed }: Readonly<{ worker: string; listed: Option<readonly Held[]> }>): readonly string[] => {
  const all = getOr(listed, []);
  const classes = all.filter((held) => held.script === worker).map((held) => held.class);
  const cannotTell = `whether the retired Worker "${RETIRED.worker}" is gone cannot be told:`;
  return worker !== RETIRED.worker
    ? []
    : listed.t === "none"
      ? [`${cannotTell} Cloudflare did not list the account's Durable Object namespaces. Is \`cf\` logged in?`]
      : all.length === 0
        ? [`${cannotTell} the account has no Durable Object namespace at all. Is CLOUDFLARE_ACCOUNT_ID the right one?`]
        : all.length >= LISTED
          ? [`${cannotTell} the account has ${LISTED} Durable Object namespaces or more, and only the first ${LISTED} were read.`]
          : classes.includes(RETIRED.class)
            ? [`the retired Worker "${RETIRED.worker}" is still there with what it stored, and this code can reach none of it. Delete it first (docs/production.md).`]
            : classes.length === 0 || classes.includes(OURS)
              ? []
              : [`"${worker}" is a Worker this code does not know: its Durable Object classes are ${classes.join(", ")}.`];
};
