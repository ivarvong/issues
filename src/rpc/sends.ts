// The sends of ONE call that is made through a plain method (not the wire method of client.ts): the first, a
// hedge when it is late, and one retry when a send fails with an error the platform marks retryable. A pure
// machine: the clock, the randomness and the sending are the caller's (src/rpc.ts `attempted`).
//
//   sending --answered-->                       ended, answered by that send
//   sending --hedge_due, first send still out--> sending, one more send (the hedge)
//   sending --transient, no retry yet-->         sending, backing off; then --retry_due--> one more send (the retry)
//   sending --overloaded-->                      sending, barred: nothing more is ever sent (it would add load)
//   sending --fatal | timeout-->                 sending (that send is over; it is not sent again)
//   sending, nothing out and no retry waiting--> ended, unanswered
//
// So a call is at most THREE sends: the first, at most one hedge, at most one retry. The hedge is only for a
// first send that is still out and has not failed: once a retry is waiting or sent, or the call is barred,
// no hedge joins it. A retry may follow a hedge (either of the two sends failed transient).
// Every send is given what is left of `total_ms`, and a backoff that would end at or past it is not begun,
// so the call ends within `total_ms` whatever happens.
import type { Option } from "../core/option.ts";
import type { ErrorClass } from "./client.ts";
import type { Backoff, Hedge } from "./policy.ts";
import { backoffCeiling } from "./policy.ts";

// `hedge`: none, the call is never sent early a second time. `retry`: none, a transient failure is not sent
// again; some, the wait before the one retry is a random share ("full" jitter) of the backoff's ceiling.
export type Plan = Readonly<{ total_ms: number; hedge: Option<Hedge>; retry: Option<Backoff> }>;
// How one send landed, in the library's words (client.ts `attemptOutcome`).
export type Landing = "answered" | "timeout" | ErrorClass;
// `made`: sends begun. `out`: sends not yet landed. `retry`: unused, waiting out its backoff, sent, or barred.
export type Retry = "unused" | "waiting" | "sent" | "barred";
export type Sends =
  | Readonly<{ t: "sending"; made: number; out: number; hedged: boolean; retry: Retry }>
  | Readonly<{ t: "ended"; made: number; hedged: boolean; retried: boolean; answered_by: number }>; // answered_by 0: none
// `elapsed_ms`: since the first send. `random`: uniform in [0, 1).
export type Event =
  | Readonly<{ t: "landed"; attempt: number; landing: Landing; elapsed_ms: number; random: number }>
  | Readonly<{ t: "hedge_due" }>
  | Readonly<{ t: "retry_due" }>;
// `send`: begin send number `attempt`, on a new stub. `wait`: come back with `retry_due` after `ms`.
export type Action = Readonly<{ t: "send"; attempt: number }> | Readonly<{ t: "wait"; ms: number }> | Readonly<{ t: "finish"; answered_by: number }>;
export type Stepped = Readonly<{ state: Sends; actions: readonly Action[] }>;

export const begun: Stepped = { state: { t: "sending", made: 1, out: 1, hedged: false, retry: "unused" }, actions: [{ t: "send", attempt: 1 }] };
// The most sends a plan can make.
export const maxSends = (plan: Plan): number => 1 + (plan.hedge.t === "some" ? 1 : 0) + (plan.retry.t === "some" ? 1 : 0);

type Sending = Extract<Sends, { t: "sending" }>;
const ending = ({ state, answered_by }: Readonly<{ state: Sending; answered_by: number }>): Stepped => ({
  state: { t: "ended", made: state.made, hedged: state.hedged, retried: state.retry === "sent", answered_by },
  actions: [{ t: "finish", answered_by }],
});
// A send is over and nothing was begun in its place: the call ends when nothing is out and no retry is waiting.
const settled = (state: Sending): Stepped => (state.out === 0 && state.retry !== "waiting" ? ending({ state, answered_by: 0 }) : { state, actions: [] });
const oneMore = (state: Sending): Stepped => ({ state: { ...state, made: state.made + 1, out: state.out + 1 }, actions: [{ t: "send", attempt: state.made + 1 }] });

const landed = ({ plan, state, event }: Readonly<{ plan: Plan; state: Sending; event: Extract<Event, { t: "landed" }> }>): Stepped => {
  const over: Sending = { ...state, out: state.out - 1 };
  switch (event.landing) {
    case "answered":
      return ending({ state: over, answered_by: event.attempt });
    case "transient": {
      // The one retry there is, so the ceiling is the first one's: min(max_ms, 2 * base_ms).
      const ms = plan.retry.t === "some" ? Math.floor(event.random * backoffCeiling(plan.retry.value, 1)) : 0;
      return plan.retry.t === "some" && over.retry === "unused" && event.elapsed_ms + ms < plan.total_ms ? { state: { ...over, retry: "waiting" }, actions: [{ t: "wait", ms }] } : settled(over);
    }
    case "overloaded":
      // A retry that was waiting is given up too: its `retry_due` finds the call barred.
      return settled({ ...over, retry: "barred" });
    case "fatal":
    case "timeout":
      return settled(over);
  }
};

export const step = ({ plan, state, event }: Readonly<{ plan: Plan; state: Sends; event: Event }>): Stepped => {
  switch (state.t) {
    case "ended":
      return { state, actions: [] }; // a send that lands, or a timer that fires, after the call is over
    case "sending":
      switch (event.t) {
        case "landed":
          return landed({ plan, state, event });
        case "hedge_due":
          return plan.hedge.t === "some" && !state.hedged && state.retry === "unused" && state.out > 0 ? oneMore({ ...state, hedged: true }) : { state, actions: [] };
        case "retry_due":
          return state.retry === "waiting" ? oneMore({ ...state, retry: "sent" }) : settled(state);
      }
  }
};
