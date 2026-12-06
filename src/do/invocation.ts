// One invocation of a Durable Object (a method call, an alarm) as one unit of work: what it used is counted
// while it runs, its cost travels back to the caller on the reply, and ONE wide event (`span: "object"`) is
// written when the invocation is over, which is when the work it left behind its reply has ended too.
// Every public method and alarm of every class goes through `invoked`. docs/internals.md "Cost" is the manual.
import type { Cost, Touched } from "../core/cost.ts";
import { charged } from "../core/cost.ts";
import { buildId, placeOf } from "../rpc.ts";
import type { Attrs } from "../telemetry.ts";
import { NOTHING_SPENT, behind, ended, line, mark, noted, scoped, spend, spent, summed } from "../telemetry.ts";

// `object`: the class. `method`: the method, or "alarm". `outcome`: what the event calls the reply. `identity`:
// what else the event says about whose work this was, read when the event is written. `carry`: the reply with
// this invocation's cost on it (`carried`, for a reply with `touched`).
export type Invoking<R> = Readonly<{
  ctx: DurableObjectState;
  object: string;
  method: string;
  work: () => R | Promise<R>;
  outcome: (reply: R) => string;
  identity: () => Attrs;
  carry: (carrying: Readonly<{ reply: R; cost: Cost }>) => R;
}>;
export const carried = <R extends Readonly<{ touched: Touched }>>({ reply, cost }: Readonly<{ reply: R; cost: Cost }>): R => ({ ...reply, touched: charged({ touched: reply.touched, cost }) });
export const uncarried = <R>({ reply }: Readonly<{ reply: R }>): R => reply;

// The storage part of the cost, as the wide event says it.
const costAttrs = (): Attrs => {
  const used = spent();
  return { "cost.statements": used.statements, "cost.rows_read": used.rows_read, "cost.rows_written": used.rows_written, "cost.alarms_set": used.alarms_set, "cost.alarms_deleted": used.alarms_deleted };
};
type Replied<R> = Readonly<{ t: "replied"; reply: R; outcome: string; ran_ms: number }> | Readonly<{ t: "threw"; ran_ms: number }>;

export const invoked = <R>({ ctx, object, method, work, outcome, identity, carry }: Invoking<R>): Promise<R> =>
  scoped(() => {
    const started = Date.now();
    // `work` starts now, inside the unit, exactly as it would have without this wrapper.
    const running = new Promise<R>((resolve) => resolve(work()));
    const replying = running.then((reply) => {
      const used = spent();
      // On the span while it is still open: the cost as of the reply.
      mark(costAttrs());
      return { reply: carry({ reply, cost: { requests: 1, statements: used.statements, rows_read: used.rows_read, rows_written: used.rows_written, alarms_set: used.alarms_set } }), outcome: outcome(reply), ran_ms: Date.now() - started };
    });
    // The event waits for what the invocation left running. Nothing is added to wait for: every such piece of
    // work is a bounded call or a storage operation, so the object is kept in memory no longer than it was.
    const over = replying
      .then(
        (replied): Replied<R> => ({ t: "replied", ...replied }),
        (): Replied<R> => ({ t: "threw", ran_ms: Date.now() - started }),
      )
      .then(async (replied) => {
        await ended();
        const active_ms = Date.now() - started;
        const calls = summed((key) => key.startsWith("rpc."));
        line("object", {
          ...noted(),
          ...identity(),
          object,
          method,
          outcome: replied.t === "replied" ? replied.outcome : "threw",
          build: buildId(),
          jurisdiction: placeOf(ctx.id).jurisdiction,
          ran_ms: replied.ran_ms,
          // Calls it made, and the time they took in all: the shard put, the config ask, the stream send.
          "downstream.count": calls.count,
          downstream_ms: calls.total_ms,
          background_ms: Math.max(0, active_ms - replied.ran_ms),
          ...costAttrs(),
          "cost.active_ms": active_ms,
        });
        return active_ms;
      });
    ctx.waitUntil(over);
    return replying.then((replied) => replied.reply);
  });

// Work an invocation leaves running behind its reply: kept alive by the runtime, and waited for by the event.
export const background = ({ ctx, work }: Readonly<{ ctx: DurableObjectState; work: Promise<unknown> }>): void => {
  behind(work);
  ctx.waitUntil(work);
};
// The alarm, through the same meter: the platform bills each setAlarm() as one row written.
export const alarmAt = ({ ctx, at }: Readonly<{ ctx: DurableObjectState; at: number }>): void => {
  spend({ ...NOTHING_SPENT, alarms_set: 1 });
  background({ ctx, work: ctx.storage.setAlarm(at) });
};
export const alarmOff = (ctx: DurableObjectState): void => {
  spend({ ...NOTHING_SPENT, alarms_deleted: 1 });
  background({ ctx, work: ctx.storage.deleteAlarm() });
};
