// Alerts, evaluated on the canary's cron (every 5 minutes, src/entry/gateway.ts `scheduled`) and sent to one channel.
// The deploy setting ALERT_CHANNEL turns them on, with the secrets ALERT_TARGET and ANALYTICS_TOKEN
// (ops/deployment.ts, docs/production.md); without it nothing here runs.
//
//   budget   the burn-rate rules of core/slo.ts, over customers' requests alone: the accounts named internal-* are the
//            service's own tools, and neither hide a customer's failures nor page anybody for an experiment
//   canary   the canary failed twice in a row, the second time a moment after the first. This is what watches a
//            service with little traffic. It is said at every evaluation while it lasts
//   blind    the counts could not be read, so the rules were not evaluated: said once an hour while it lasts
//
// The counts come from Analytics Engine (src/requests.ts), where a point was visible 47 to 70 seconds after it was
// written when measured, so every window ends 90 seconds ago. Nothing is stored between evaluations.
// What this cannot see is this Worker not running at all: that takes something outside it (docs/production.md).
import { array, int, intText, json, object, oneOf, record } from "../core/decode.ts";
import type { Decoder } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, head, isSome, lookup, match, none, orElse, some, somes, when } from "../core/option.ts";
import type { Count, Notice, Reading, Rule, Severity } from "../core/slo.ts";
import { RULES, WINDOW_MINUTES, burnOf, noticeOf } from "../core/slo.ts";
import { COLUMN } from "../requests.ts";
import { line } from "../telemetry.ts";

const EVERY_MINUTES = 5;
const REMIND_EVERY = 3; // evaluations: a firing rule is said again every 15 minutes
const BLIND_EVERY = 12; // evaluations: once an hour
const SETTLED_S = 90;
const FETCH_MS = 10_000;
const TRIES = 2;

// ---- the counts ---------------------------------------------------------------------------------------------------
// One query for every window of every rule, now and one evaluation ago. A count's name says which.
const nameOf = ({ rule, minutes, ago }: Readonly<{ rule: Rule; minutes: number; ago: number }>): string => `${rule.severity}_${minutes}_${ago}`;
const AGO = { now: 0, before: EVERY_MINUTES } as const;
const spans = RULES.flatMap((rule) => Object.values(AGO).flatMap((ago) => [rule.long_minutes, rule.short_minutes].map((minutes) => ({ name: nameOf({ rule, minutes, ago }), minutes, ago }))));
export const countsSql = (dataset: string, now: number): string => {
  const end = Math.floor(now / 1000) - SETTLED_S;
  const customers = (from: number, to: number): string => `${COLUMN.internal} = 'false' AND timestamp > toDateTime(${from}) AND timestamp <= toDateTime(${to})`;
  const sums = spans.flatMap(({ name, minutes, ago }) => {
    const inside = customers(end - (ago + minutes) * 60, end - ago * 60);
    return [`sumIf(_sample_interval, ${inside}) AS ${name}_all`, `sumIf(_sample_interval, ${inside} AND ${COLUMN.status} >= 500) AS ${name}_bad`];
  });
  return `SELECT ${sums.join(", ")} FROM ${dataset} WHERE timestamp > toDateTime(${end - Math.max(...spans.map((span) => span.ago + span.minutes)) * 60}) FORMAT JSON`;
};
// UInt64 arrives as a string, UInt32 as a number.
const counted: Decoder<number> = (u) => orElse(int(u), () => intText(u));
export type Counts = Readonly<Record<string, number>>;
// None unless every count that was asked for is there: a count that is missing must never read as no failures.
export const countsOf = (body: string): Option<Counts> =>
  andThen(andThen(andThen(json(body), object({ data: array(record(counted)) })), (answer) => head(answer.data)), (row) =>
    when(spans.every(({ name }) => isSome(lookup(row, `${name}_all`)) && isSome(lookup(row, `${name}_bad`))), () => row),
  );
const countIn = (counts: Counts, name: string): Count => ({ all: getOr(lookup(counts, `${name}_all`), 0), bad: getOr(lookup(counts, `${name}_bad`), 0) });
const readingIn = ({ counts, rule, ago }: Readonly<{ counts: Counts; rule: Rule; ago: number }>): Reading => ({
  long: countIn(counts, nameOf({ rule, minutes: rule.long_minutes, ago })),
  short: countIn(counts, nameOf({ rule, minutes: rule.short_minutes, ago })),
});

// ---- what is said -------------------------------------------------------------------------------------------------
// `key`: the same for everything said about one trouble, so a pager opens one incident and closes it itself.
export type Message = Readonly<{ key: string; state: "trouble" | "over"; severity: Severity; text: string }>;
const hours = (h: number): string => (h < 48 ? `${Math.max(1, Math.round(h))} h` : `${Math.round(h / 24)} days`);
const share = ({ all, bad }: Count): string => `${bad} of ${all}`;
export const budgetMessage = ({ t, rule, reading }: Notice): Message => {
  const windows = `${share(reading.long)} customer requests failed in ${rule.long_minutes} min, ${share(reading.short)} in the last ${rule.short_minutes}`;
  return {
    key: `budget-${rule.severity}`,
    severity: rule.severity,
    ...(t === "resolved"
      ? { state: "over", text: `over: ${windows}` }
      : { state: "trouble", text: `${t === "reminder" ? "still " : ""}failing customers: ${windows}. At this rate the week's error budget lasts ${hours(WINDOW_MINUTES / 60 / burnOf(reading.long))}` }),
  };
};
const canaryMessage = (failed: readonly string[]): Message => ({ key: "canary", state: "trouble", severity: "page", text: `the canary failed twice in a row: ${failed.join(", ")}` });
const BLIND: Message = { key: "blind", state: "trouble", severity: "ticket", text: "the request counts could not be read from Analytics Engine, so the error budget is not being watched" };
// `counts`: none when they could not be read. `canary`: the checks that failed twice; empty when it passed.
export const messagesOf = ({ counts, canary, scheduled_time }: Readonly<{ counts: Option<Counts>; canary: readonly string[]; scheduled_time: number }>): readonly Message[] => {
  const evaluation = Math.floor(scheduled_time / 60_000 / EVERY_MINUTES);
  const budget = match(counts, {
    none: () => (evaluation % BLIND_EVERY === 0 ? [BLIND] : []),
    some: (c) =>
      somes(RULES.map((rule) => noticeOf({ rule, now: readingIn({ counts: c, rule, ago: AGO.now }), before: readingIn({ counts: c, rule, ago: AGO.before }), remind: evaluation % REMIND_EVERY === 0 }))).map(budgetMessage),
  });
  return [...budget, ...(canary.length === 0 ? [] : [canaryMessage(canary)])];
};

// ---- the channel --------------------------------------------------------------------------------------------------
//   webhook     ALERT_TARGET is an address that takes {"text": "..."}: a Slack or Google Chat incoming webhook
//   pagerduty   ALERT_TARGET is the routing key of a PagerDuty service (Events API v2)
export type Channel = "webhook" | "pagerduty";
export const channelOf: Decoder<Channel> = oneOf(["webhook", "pagerduty"] as const);
type Post = Readonly<{ url: string; body: unknown }>;
export const postOf = ({ channel, target, worker, message }: Readonly<{ channel: Channel; target: string; worker: string; message: Message }>): Post => {
  const text = `[${message.severity}] ${worker}: ${message.text}`;
  switch (channel) {
    case "webhook":
      return { url: target, body: { text } };
    case "pagerduty":
      return {
        url: "https://events.pagerduty.com/v2/enqueue",
        body: {
          routing_key: target,
          event_action: message.state === "over" ? "resolve" : "trigger",
          dedup_key: `${worker}/${message.key}`,
          payload: { summary: text, source: worker, severity: message.severity === "page" ? "critical" : "warning" },
        },
      };
  }
};

// ---- the evaluation -----------------------------------------------------------------------------------------------
// `send`: the network's fetch, except in a test. Bounded, and tried TRIES times: an answer that is not a 2xx is a failure.
export type Send = (url: string, init: RequestInit) => Promise<Response>;
type Asking = Readonly<{ send: Send; url: string; headers: Readonly<Record<string, string>>; body: string }>;
const posted = async ({ send, url, headers, body }: Asking, left: number): Promise<Option<string>> => {
  const got = await send(url, { method: "POST", headers, body, signal: AbortSignal.timeout(FETCH_MS) }).then(
    async (response) => ({ ok: response.ok, text: await response.text() }),
    () => ({ ok: false, text: "" }),
  );
  return got.ok ? some(got.text) : left > 1 ? posted({ send, url, headers, body }, left - 1) : none;
};
export const runAlerts = async ({ env, send, canary, now, scheduled_time }: Readonly<{ env: Cloudflare.Env; send: Send; canary: readonly string[]; now: number; scheduled_time: number }>): Promise<void> => {
  const channel = channelOf(env.ALERT_CHANNEL);
  const evaluate = async (chosen: Channel): Promise<void> => {
    const body = await posted(
      { send, url: `https://api.cloudflare.com/client/v4/accounts/${env.ANALYTICS_ACCOUNT}/analytics_engine/sql`, headers: { authorization: `Bearer ${env.ANALYTICS_TOKEN}` }, body: countsSql(env.ANALYTICS_DATASET, now) },
      TRIES,
    );
    const counts = andThen(body, countsOf);
    const messages = messagesOf({ counts, canary, scheduled_time });
    const told = await Promise.all(
      messages.map((message) => {
        const post = postOf({ channel: chosen, target: env.ALERT_TARGET, worker: env.WORKER, message });
        return posted({ send, url: post.url, headers: { "content-type": "application/json" }, body: JSON.stringify(post.body) }, TRIES);
      }),
    );
    // Neither the target nor what it answered is logged: both can hold a credential.
    line("alerts", { outcome: counts.t === "some" ? "evaluated" : "blind", said: messages.map((message) => `${message.key}:${message.state}`).join(","), undelivered: told.filter((t) => t.t === "none").length });
  };
  await match(channel, { none: () => Promise.resolve(), some: evaluate });
};
