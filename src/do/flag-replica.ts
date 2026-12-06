// FlagReplicaDO: one of three replicas of the global feature-flag ruleset (flags-0, flags-1, flags-2; see
// docs/flags.md). It holds the ruleset and its part in the agreement on the next one, and decides nothing
// itself: a thin shell over `replicaStep` in core/flags.ts. Request paths never call it: they read the
// ruleset through ConfigEntry's cache.
// Every method is idempotent and marked retryable. A replica that was never written answers the empty
// ruleset (version 0), which is every flag at its default.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, object, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { getOr, head, map, none, option, some } from "../core/option.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { annotate } from "../telemetry.ts";
import { hasTable, one } from "./sql.ts";

const DDL = [
  "CREATE TABLE IF NOT EXISTS ruleset (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, change_id TEXT NOT NULL, flags TEXT NOT NULL)",
  // The replica's part in the agreement on one version: the ballot it promised, and what it accepted (a JSON
  // list of none or one). Added inside epoch 8, like flag_overrides: a replica written before it has promised nothing.
  "CREATE TABLE IF NOT EXISTS proposal (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, promised TEXT NOT NULL, accepted TEXT NOT NULL)",
];
const rowOf: Decoder<F.Ruleset> = object({ version: int, change_id: str, flags: jsonOf(F.rulesOf) });
const proposalOf: Decoder<F.Proposal> = (u) => map(object({ version: int, promised: jsonOf(F.ballotOf), accepted: jsonOf(array(F.acceptedOf)) })(u), (row) => ({ ...row, accepted: head(row.accepted) }));

// `ruleset`: what the replica holds now, after the call. `promised`: the greatest ballot it has promised in the
// agreement on the next version.
export type ReplicaReply = Readonly<{ outcome: Outcome; ruleset: F.Ruleset; promised: F.Ballot; touched: Touched }>;
// `granted`: the replica promised, or accepted. `accepted`: what it has accepted for the next version, if anything.
export type AgreementReply = ReplicaReply & Readonly<{ granted: boolean; accepted: Option<F.Accepted> }>;

const offeredBy = (message: F.ReplicaMessage): Option<F.Ruleset> => (message.t === "prepare" ? none : some(message.ruleset));

export class FlagReplicaDO extends DurableObject {
  private self(replica: string): Touch {
    return { cls: "config", name: getOr(option(this.ctx.id.name), replica), via: "direct" };
  }

  // Reading a replica that was never written writes nothing.
  private replica(): F.Replica {
    const sql = this.ctx.storage.sql;
    const held = getOr(hasTable(sql, "ruleset") ? one({ sql, decoder: rowOf, query: "SELECT version, change_id, flags FROM ruleset", bindings: [] }) : none, F.EMPTY_RULESET);
    const proposal = getOr(hasTable(sql, "proposal") ? one({ sql, decoder: proposalOf, query: "SELECT version, promised, accepted FROM proposal", bindings: [] }) : none, F.NEW_REPLICA.proposal);
    return { held, proposal: F.openProposal({ held, proposal }) };
  }

  // One step of the machine, in one transaction: load, step, store what changed.
  // A ruleset over the size cap is neither accepted nor stored: the operator API never sends one.
  private step(replica: string, message: F.ReplicaMessage): AgreementReply {
    const sql = this.ctx.storage.sql;
    const fits = getOr(map(offeredBy(message), (offered) => JSON.stringify(offered.flags).length <= F.FLAG_LIMITS.ruleset_bytes), true);
    const stepped = this.ctx.storage.transactionSync(() => {
      const before = this.replica();
      const next = fits ? F.replicaStep(before, message) : { replica: before, granted: false };
      (next.replica === before ? [] : DDL).forEach((ddl) => sql.exec(ddl));
      (next.replica.held === before.held ? [] : [next.replica.held]).forEach((held) =>
        sql.exec("INSERT OR REPLACE INTO ruleset (one, version, change_id, flags) VALUES (1, ?, ?, ?)", held.version, held.change_id, JSON.stringify(held.flags)),
      );
      (next.replica.proposal === before.proposal ? [] : [next.replica.proposal]).forEach((proposal) =>
        sql.exec("INSERT OR REPLACE INTO proposal (one, version, promised, accepted) VALUES (1, ?, ?, ?)", proposal.version, JSON.stringify(proposal.promised), JSON.stringify(proposal.accepted.t === "some" ? [proposal.accepted.value] : [])),
      );
      return next;
    });
    const open = F.openProposal(stepped.replica);
    annotate("flags.transition", {
      method: message.t,
      outcome: !fits ? "too_large" : stepped.granted ? "granted" : "refused",
      "flags.version": stepped.replica.held.version,
      "flags.offered": getOr(map(offeredBy(message), (offered) => offered.version), message.t === "prepare" ? message.version : 0),
      "flags.round": open.promised.round,
    });
    return { outcome: "ok", ruleset: stepped.replica.held, promised: open.promised, granted: stepped.granted, accepted: open.accepted, touched: [this.self(replica)] };
  }

  read(i: Readonly<{ replica: string }>): ReplicaReply {
    const replica = this.replica();
    return { outcome: "ok", ruleset: replica.held, promised: replica.proposal.promised, touched: [this.self(i.replica)] };
  }

  // Promise to accept nothing for `version` under a lesser ballot, and say what was accepted for it already.
  prepare(i: Readonly<{ replica: string; version: number; ballot: F.Ballot }>): AgreementReply {
    return this.step(i.replica, { t: "prepare", version: i.version, ballot: i.ballot });
  }

  // Accept the ruleset as the next version, unless a greater ballot was promised since.
  accept(i: Readonly<{ replica: string; ballot: F.Ballot; ruleset: F.Ruleset }>): AgreementReply {
    return this.step(i.replica, { t: "accept", ballot: i.ballot, ruleset: i.ruleset });
  }

  // Keep the greater of what is held and what is offered. The same store again, an older one arriving late,
  // or two at once all leave the replica holding the greatest it was ever offered. Only a ruleset that two
  // replicas accepted, or that a replica already holds, is ever sent here (entry/flags.ts).
  store(i: Readonly<{ replica: string; ruleset: F.Ruleset }>): ReplicaReply {
    return this.step(i.replica, { t: "store", ruleset: i.ruleset });
  }

  // Every method is idempotent: the runtime may run one again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.read, p.prepare, p.accept, p.store);
  }
}
