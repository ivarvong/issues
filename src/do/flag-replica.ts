// FlagReplicaDO: one of three replicas of the global feature-flag ruleset (flags-0, flags-1, flags-2; see
// docs/flags.md). It holds the ruleset and its part in the agreement on the next one, and decides nothing
// itself: the RPC library's server (src/rpc/server.ts) around `replicaStep` in core/flags.ts. Request paths
// never call it: they read the ruleset through ConfigEntry's cache.
// A replica that was never written answers the empty ruleset (version 0), which is every flag at its default.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { array, int, jsonOf, object, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import type { Option } from "../core/option.ts";
import { getOr, head, map, none, option } from "../core/option.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { buildId, sinkServed } from "../rpc.ts";
import type { Wire } from "../rpc/protocol.ts";
import type { Stepped as RpcStepped } from "../rpc/server.ts";
import { serverOf } from "../rpc/server.ts";
import { counted } from "../rpc/sqlite.ts";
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

// The replies of the four methods that predate the wire method `rpc`. They go when those methods do.
export type ReplicaReply = Readonly<{ outcome: Outcome; ruleset: F.Ruleset; promised: F.Ballot; touched: Touched }>;
export type AgreementReply = ReplicaReply & Readonly<{ granted: boolean; accepted: Option<F.Accepted> }>;

type Stepped = RpcStepped<F.ReplicaMessage, F.ReplicaReply, F.Replica>;

export class FlagReplicaDO extends DurableObject {
  private readonly database = counted(this.ctx.storage.sql);
  // The object as a server: one pure step (core/flags.ts `replicaStep`) between a load and a save, in one
  // transaction. Reading a replica that was never written writes nothing; the tables are made by its first change.
  private readonly server = serverOf<F.ReplicaMessage, F.ReplicaReply, F.Replica>({
    protocol: F.REPLICA_PROTOCOL,
    step: F.replicaStep,
    store: {
      transaction: (work) => this.ctx.storage.transactionSync(work),
      load: () => {
        const sql = this.database.sql;
        const held = getOr(hasTable(sql, "ruleset") ? one({ sql, decoder: rowOf, query: "SELECT version, change_id, flags FROM ruleset", bindings: [] }) : none, F.EMPTY_RULESET);
        const proposal = getOr(hasTable(sql, "proposal") ? one({ sql, decoder: proposalOf, query: "SELECT version, promised, accepted FROM proposal", bindings: [] }) : none, F.NEW_REPLICA.proposal);
        return { held, proposal: F.openProposal({ held, proposal }) };
      },
      save: ({ before, after }) => {
        const sql = this.database.sql;
        (after === before ? [] : DDL).forEach((ddl) => sql.exec(ddl));
        (after.held === before.held ? [] : [after.held]).forEach((held) => sql.exec("INSERT OR REPLACE INTO ruleset (one, version, change_id, flags) VALUES (1, ?, ?, ?)", held.version, held.change_id, JSON.stringify(held.flags)));
        (after.proposal === before.proposal ? [] : [after.proposal]).forEach((proposal) =>
          sql.exec("INSERT OR REPLACE INTO proposal (one, version, promised, accepted) VALUES (1, ?, ?, ?)", proposal.version, JSON.stringify(proposal.promised), JSON.stringify(proposal.accepted.t === "some" ? [proposal.accepted.value] : [])),
        );
      },
      statements: this.database.statements,
    },
    replies: none, // every message is naturally idempotent
    build: buildId,
    sink: sinkServed,
    now: Date.now,
  });

  // What the application says about a step, beside the library's own `rpc.served` line. A read is not a transition.
  private noted(stepped: Stepped): Stepped {
    const { message, reply } = stepped;
    (message.t === "read" ? [] : [message]).forEach((changing) =>
      annotate("flags.transition", {
        method: changing.t,
        outcome: !F.fits(changing) ? "too_large" : reply.granted ? "granted" : "refused",
        "flags.version": reply.ruleset.version,
        "flags.offered": changing.t === "prepare" ? changing.version : changing.ruleset.version,
        "flags.round": reply.promised.round,
      }),
    );
    return stepped;
  }

  // The wire method: every message this object takes arrives here (src/rpc, docs/rpc.md).
  rpc(call: unknown): Wire {
    const served = this.server.handle(call);
    map(served.stepped, (stepped) => this.noted(stepped));
    return served.wire;
  }

  // ---- the four methods from before `rpc`: the same step, for callers that still run the code before it ----
  private self(replica: string): Touch {
    return { cls: "config", name: getOr(option(this.ctx.id.name), replica), via: "direct" };
  }
  private old(replica: string, message: F.ReplicaMessage): AgreementReply {
    const { reply } = this.noted(this.server.apply(message));
    return { outcome: "ok", ruleset: reply.ruleset, promised: reply.promised, granted: reply.granted, accepted: reply.accepted, touched: [this.self(replica)] };
  }

  read(i: Readonly<{ replica: string }>): ReplicaReply {
    const { outcome, ruleset, promised, touched } = this.old(i.replica, { t: "read" });
    return { outcome, ruleset, promised, touched };
  }

  prepare(i: Readonly<{ replica: string; version: number; ballot: F.Ballot }>): AgreementReply {
    return this.old(i.replica, { t: "prepare", version: i.version, ballot: i.ballot });
  }

  accept(i: Readonly<{ replica: string; ballot: F.Ballot; ruleset: F.Ruleset }>): AgreementReply {
    return this.old(i.replica, { t: "accept", ballot: i.ballot, ruleset: i.ruleset });
  }

  store(i: Readonly<{ replica: string; ruleset: F.Ruleset }>): ReplicaReply {
    const { outcome, ruleset, promised, touched } = this.old(i.replica, { t: "store", ruleset: i.ruleset });
    return { outcome, ruleset, promised, touched };
  }

  // Every method is idempotent, so the runtime may run one again when it cannot tell whether a call arrived.
  // For `rpc` that holds because every message kind of this protocol is naturally idempotent (docs/rpc.md).
  static {
    const p = this.prototype;
    retryable(p.rpc, p.read, p.prepare, p.accept, p.store);
  }
}
