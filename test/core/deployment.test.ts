// Where this may be deployed (ops/deployment.ts): never over the Worker it replaces, and never sharing with it.
import { expect, test } from "vitest";
import { none, some } from "../../src/core/option.ts";
import { RETIRED, deployment, nameProblems, problemsOf } from "../../ops/deployment.ts";

const good = { ISSUES_URL: "https://issues.example.com", ISSUES_READS_STREAM: "a".repeat(32), ISSUES_EVENTS_STREAM: "b".repeat(32), CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) };
const problems = (over: Readonly<Record<string, string>>): readonly string[] => problemsOf(deployment({ ...good, ...over }));

test("a deployment with its own name, streams and address is allowed, and everything not set has a value of its own", () => {
  expect(problems({})).toEqual([]);
  expect(deployment({})).toEqual({ worker: "issues-prod", url: "", account: "", dataset: "issues_prod_requests", reads: "0".repeat(32), events: "0".repeat(32), bucket: "issues-prod-events", rates: { read: "4211", write: "4212", tight: "4213" }, alerts: "" });
});

test("whatever belongs to the Worker being replaced is refused by name, and so is a setting that is missing or malformed", () => {
  const [stream] = RETIRED.streams;
  const refused = [
    { ISSUES_WORKER: RETIRED.worker }, // its dataset and bucket, by default
    { ISSUES_REQUESTS_DATASET: RETIRED.dataset },
    { ISSUES_READS_STREAM: stream },
    { ISSUES_EVENTS_BUCKET: RETIRED.bucket },
    { ISSUES_RATE_NAMESPACES: "4201,4212,4213" },
    { ISSUES_RATE_NAMESPACES: "1,1,2" },
    { ISSUES_RATE_NAMESPACES: "1,2,3,4" },
    { ISSUES_READS_STREAM: "" },
    { ISSUES_EVENTS_STREAM: "a".repeat(32) },
    { ISSUES_URL: "http://localhost:8787" },
    { CLOUDFLARE_ACCOUNT_ID: "" },
    { ALERT_CHANNEL: "email" },
    { ISSUES_WORKER: "Issues_Prod" },
  ];
  expect(refused.map((over) => problems(over).length > 0)).toEqual(refused.map(() => true));
});

test("the retired Worker's name may be used once Cloudflare says that Worker is gone, and by this code after that; any doubt refuses it", () => {
  const other = [{ script: "issues-prod", class: "PoolDO" }];
  const old = ["IssueDO", "NamespaceDO", "IndexShard", "AccountConfigDO", "FlagReplicaDO"].map((name) => ({ script: "issues", class: name }));
  const ours = ["IssueDO", "NamespaceDO", "IndexShard", "PoolDO", "AccountDO", "FlagReplicaDO"].map((name) => ({ script: "issues", class: name }));
  const asked = { worker: RETIRED.worker };
  expect(nameProblems({ ...asked, listed: some(other) })).toEqual([]); // deleted
  expect(nameProblems({ ...asked, listed: some([...other, ...ours]) })).toEqual([]); // replaced by this code
  const refused = [none, some([]), some([...other, ...old]), some([...ours, ...old]), some([{ script: "issues", class: "Board" }]), some(Array.from({ length: 1_000 }, () => ({ script: "x", class: "Y" })))];
  expect(refused.map((listed) => nameProblems({ ...asked, listed }).length)).toEqual(refused.map(() => 1));
  // No other name is asked about.
  expect(nameProblems({ worker: "issues-prod", listed: none })).toEqual([]);
});
