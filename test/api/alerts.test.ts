// The alerts (src/entry/alerts.ts): what is read, what is said, and to whom. No request leaves the test.
import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { hexOf } from "../../src/core/decode.ts";
import { getOr, isSome, map, none, option, some } from "../../src/core/option.ts";
import type { Counts, Send } from "../../src/entry/alerts.ts";
import { countsOf, countsSql, messagesOf, postOf, runAlerts } from "../../src/entry/alerts.ts";

const NOW = Date.parse("2026-12-23T12:00:00Z");
// Every count the query asks for, as Analytics Engine answers it: 64-bit sums as strings. `given`: those that are not 0.
const row = (given: Readonly<Record<string, number>>): Readonly<Record<string, string>> =>
  Object.fromEntries([...countsSql("d", NOW).matchAll(/ AS (\w+)/g)].map((found) => String(found[1])).map((name) => [name, String(getOr(option(given[name]), 0))]));
const failing = { page_60_0_all: 1_000, page_60_0_bad: 40, page_5_0_all: 100, page_5_0_bad: 9 };
const counts = (given: Readonly<Record<string, number>>): Counts => getOr(countsOf(JSON.stringify({ data: [row(given)] })), {});
// 12:00 is a top of the hour and a third evaluation; 12:05 is neither.
const [HOUR, BETWEEN] = [NOW, NOW + 300_000];

test("the query counts customers alone, over windows that end 90 seconds ago, and an answer that lacks a count is no answer", () => {
  const sql = countsSql("issues_prod_requests", NOW);
  const end = NOW / 1000 - 90;
  expect(sql).toContain(`sumIf(_sample_interval, blob4 = 'false' AND timestamp > toDateTime(${end - 3_600}) AND timestamp <= toDateTime(${end}) AND double1 >= 500) AS page_60_0_bad`);
  expect(sql).toContain(`FROM issues_prod_requests WHERE timestamp > toDateTime(${end - 365 * 60})`);
  const whole = row({});
  const short = Object.fromEntries(Object.entries(whole).slice(1));
  expect([{ data: [whole] }, { data: [short] }, { data: [] }, { errors: [] }].map((body) => isSome(countsOf(JSON.stringify(body))))).toEqual([true, false, false, false]);
  expect(isSome(countsOf("not json"))).toBe(false);
});

test("customers failing pages with how much, and how long the budget lasts; it is said again every 15 minutes and closed when it is over", () => {
  const said = (given: Readonly<Record<string, number>>, scheduled_time: number) => messagesOf({ counts: some(counts(given)), canary: [], scheduled_time });
  expect(said(failing, BETWEEN)).toEqual([{ key: "budget-page", severity: "page", state: "trouble", text: "failing customers: 40 of 1000 customer requests failed in 60 min, 9 of 100 in the last 5. At this rate the week's error budget lasts 4 h" }]);
  const before = { page_60_5_all: 1_000, page_60_5_bad: 40, page_5_5_all: 100, page_5_5_bad: 9 };
  expect(said({ ...failing, ...before }, BETWEEN)).toEqual([]);
  expect(said({ ...failing, ...before }, HOUR).map((message) => message.text.slice(0, 24))).toEqual(["still failing customers: "].map((text) => text.slice(0, 24)));
  expect(said({ ...before, page_60_0_all: 1_000, page_60_0_bad: 35 }, BETWEEN)).toEqual([{ key: "budget-page", severity: "page", state: "over", text: "over: 35 of 1000 customer requests failed in 60 min, 0 of 0 in the last 5" }]);
  expect(said({}, HOUR)).toEqual([]);
});

test("a canary that failed twice pages whatever the counts say, and counts that cannot be read are said once an hour", () => {
  expect(messagesOf({ counts: some(counts({})), canary: ["list_after_patch"], scheduled_time: BETWEEN }).map((m) => [m.key, m.severity, m.text])).toEqual([["canary", "page", "the canary failed twice in a row: list_after_patch"]]);
  expect([messagesOf({ counts: none, canary: [], scheduled_time: HOUR }), messagesOf({ counts: none, canary: [], scheduled_time: BETWEEN })].map((messages) => messages.map((m) => [m.key, m.severity]))).toEqual([[["blind", "ticket"]], []]);
});

test("each channel gets what it takes: a webhook a text, PagerDuty an event that opens and closes one incident", () => {
  const trouble = { key: "canary", state: "trouble", severity: "page", text: "the canary failed" } as const;
  expect(postOf({ channel: "webhook", target: "https://hooks.example.com/x", worker: "issues-prod", message: trouble })).toEqual({ url: "https://hooks.example.com/x", body: { text: "[page] issues-prod: the canary failed" } });
  const event = (state: "trouble" | "over") => postOf({ channel: "pagerduty", target: "a-routing-key", worker: "issues-prod", message: { ...trouble, state } }).body;
  expect(event("trouble")).toEqual({ routing_key: "a-routing-key", event_action: "trigger", dedup_key: "issues-prod/canary", payload: { summary: "[page] issues-prod: the canary failed", source: "issues-prod", severity: "critical" } });
  expect(event("over")).toMatchObject({ event_action: "resolve", dedup_key: "issues-prod/canary" });
});

test("an evaluation reads the counts and posts what it has to say, each tried twice; with no channel set nothing is asked of anybody", async () => {
  const token = hexOf(crypto.getRandomValues(new Uint8Array(8)));
  const sent: { url: string; authorization: string; body: string }[] = [];
  // The query fails once and then answers; the webhook always answers.
  const network: Send = (url, init) => {
    sent.push({ url, authorization: getOr(option(new Headers(init.headers).get("authorization")), ""), body: JSON.stringify(init.body) });
    return Promise.resolve(url.includes("analytics_engine") && sent.length === 1 ? new Response("busy", { status: 503 }) : new Response(url.includes("analytics_engine") ? JSON.stringify({ data: [row(failing)] }) : "ok"));
  };
  const on = { ...env, ALERT_CHANNEL: "webhook", ALERT_TARGET: "https://hooks.example.com/x", ANALYTICS_TOKEN: token, ANALYTICS_ACCOUNT: "an-account", ANALYTICS_DATASET: "issues_prod_requests", WORKER: "issues-prod" };
  await runAlerts({ env: on, send: network, canary: [], now: NOW, scheduled_time: BETWEEN });
  expect(sent.map((s) => [s.url, s.authorization])).toEqual([
    ["https://api.cloudflare.com/client/v4/accounts/an-account/analytics_engine/sql", `Bearer ${token}`],
    ["https://api.cloudflare.com/client/v4/accounts/an-account/analytics_engine/sql", `Bearer ${token}`],
    ["https://hooks.example.com/x", ""],
  ]);
  expect(getOr(map(option(sent[2]), (s) => s.body), "")).toContain("[page] issues-prod: failing customers");
  await runAlerts({ env: { ...on, ALERT_CHANNEL: "" }, send: network, canary: ["run"], now: NOW, scheduled_time: HOUR });
  expect(sent).toHaveLength(3);
});
