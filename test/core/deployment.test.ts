// Where this may be deployed (ops/deployment.ts): never over the Worker it replaces, and never sharing with it.
import { expect, test } from "vitest";
import { RETIRED, deployment, problemsOf } from "../../ops/deployment.ts";

const good = { ISSUES_URL: "https://issues.example.com", ISSUES_READS_STREAM: "a".repeat(32), ISSUES_EVENTS_STREAM: "b".repeat(32), CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) };
const problems = (over: Readonly<Record<string, string>>): readonly string[] => problemsOf(deployment({ ...good, ...over }));

test("a deployment with its own name, streams and address is allowed, and everything not set has a value of its own", () => {
  expect(problems({})).toEqual([]);
  expect(deployment({})).toEqual({ worker: "issues-prod", url: "", account: "", dataset: "issues_prod_requests", reads: "0".repeat(32), events: "0".repeat(32), bucket: "issues-prod-events", rates: { read: "4211", write: "4212", tight: "4213" }, alerts: "" });
});

test("whatever belongs to the Worker being replaced is refused by name, and so is a setting that is missing or malformed", () => {
  const [stream] = RETIRED.streams;
  const refused = [
    { ISSUES_WORKER: RETIRED.worker },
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
