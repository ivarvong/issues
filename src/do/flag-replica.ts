// FlagReplicaDO: one of three replicas of the global feature-flag ruleset (flags-0, flags-1, flags-2; see
// docs/flags.md). It holds the ruleset and its part in the agreement on the next one, and decides nothing
// itself: the RPC library's server (src/rpc/server.ts) around `replicaStep` in core/flags.ts. Request paths
// never call it: they read the ruleset through ConfigEntry's cache.
// A replica that was never written answers the empty ruleset (version 0), which is every flag at its default.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { anything, array, int, jsonOf, object, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import { getOr, head, map, none } from "../core/option.ts";
import { buildId, injecting, sinkServed } from "../rpc.ts";
import type { Wire } from "../rpc/protocol.ts";
import type { Stepped as RpcStepped } from "../rpc/server.ts";
import { serverOf } from "../rpc/server.ts";
import { annotate } from "../telemetry.ts";
import { invoked, uncarried } from "./invocation.ts";
import type { Tables } from "./sql.ts";
import { one, stored, tablesOf } from "./sql.ts";

// A replica's name carries no epoch, so a replica can hold one table and not the other: each is asked for by
// name, once per wake (sql.ts `Tables`), and made by the first change that finds it missing.
const TABLES = [
  { name: "ruleset", ddl: "CREATE TABLE IF NOT EXISTS ruleset (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, change_id TEXT NOT NULL, flags TEXT NOT NULL)" },
  // The replica's part in the agreement on one version: the ballot it promised, and what it accepted (a JSON
  // list of none or one). Added on 2026-12-06: a replica written before it has promised nothing.
  { name: "proposal", ddl: "CREATE TABLE IF NOT EXISTS proposal (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, promised TEXT NOT NULL, accepted TEXT NOT NULL)" },
  // The ruleset's fault rules (docs/chaos.md), a JSON list written with the ruleset row. Added on 2026-12-06:
  // a replica written before it holds a ruleset with no fault rules.
  { name: "fault_rules", ddl: "CREATE TABLE IF NOT EXISTS fault_rules (one INTEGER PRIMARY KEY CHECK (one = 1), rules TEXT NOT NULL)" },
];
const rowOf = object({ version: int, change_id: str, flags: jsonOf(F.rulesOf) });
const faultsOf = object({ rules: jsonOf(array(anything)) });
const proposalOf: Decoder<F.Proposal> = (u) => map(object({ version: int, promised: jsonOf(F.ballotOf), accepted: jsonOf(array(F.acceptedOf)) })(u), (row) => ({ ...row, accepted: head(row.accepted) }));

type Stepped = RpcStepped<F.ReplicaMessage, F.ReplicaReply, F.Replica>;

export class FlagReplicaDO extends DurableObject {
  // Every statement of this object runs through this port, which brings its storage up to date first and counts it (sql.ts `stored`).
  private readonly database = stored(this.ctx.storage);
  private readonly tables: Tables = tablesOf(this.database.sql);
  // The tables the transaction now running has made: remembered as made once it has committed.
  private making: readonly string[] = [];
  // The object as a server: one pure step (core/flags.ts `replicaStep`) between a load and a save, in one
  // transaction. Reading a replica that was never written writes nothing; the tables are made by its first change.
  private readonly server = serverOf<F.ReplicaMessage, F.ReplicaReply, F.Replica>({
    protocol: F.REPLICA_PROTOCOL,
    step: F.replicaStep,
    store: {
      transaction: (work) => {
        this.making = [];
        const done = this.ctx.storage.transactionSync(work);
        this.tables.made(this.making);
        return done;
      },
      load: () => {
        const sql = this.database.sql;
        const row = this.tables.has("ruleset") ? one({ sql, decoder: rowOf, query: "SELECT version, change_id, flags FROM ruleset", bindings: [] }) : none;
        const faults = row.t === "some" && this.tables.has("fault_rules") ? one({ sql, decoder: faultsOf, query: "SELECT rules FROM fault_rules", bindings: [] }) : none;
        const held = getOr(map(row, (ruleset): F.Ruleset => ({ ...ruleset, faults: getOr(map(faults, (section) => section.rules), []) })), F.EMPTY_RULESET);
        const proposal = getOr(this.tables.has("proposal") ? one({ sql, decoder: proposalOf, query: "SELECT version, promised, accepted FROM proposal", bindings: [] }) : none, F.NEW_REPLICA.proposal);
        return { held, proposal: F.openProposal({ held, proposal }) };
      },
      save: ({ before, after }) => {
        const sql = this.database.sql;
        // Only a change makes a table, and only a table this replica does not know it has (until 2026-12-06
        // both CREATE ... IF NOT EXISTS ran on every change: 2 of its 3 statements).
        const missing = after === before ? [] : TABLES.filter((table) => this.tables.unknown(table.name));
        missing.forEach((table) => sql.exec(table.ddl));
        this.making = missing.map((table) => table.name);
        (after.held === before.held ? [] : [after.held]).forEach((held) => {
          sql.exec("INSERT OR REPLACE INTO ruleset (one, version, change_id, flags) VALUES (1, ?, ?, ?)", held.version, held.change_id, JSON.stringify(held.flags));
          // The fault rules are written only when they changed: an ordinary flag write costs no extra row.
          const rules = JSON.stringify(held.faults);
          (rules === JSON.stringify(before.held.faults) ? [] : [rules]).forEach((changed) => sql.exec("INSERT OR REPLACE INTO fault_rules (one, rules) VALUES (1, ?)", changed));
        });
        (after.proposal === before.proposal ? [] : [after.proposal]).forEach((proposal) =>
          sql.exec("INSERT OR REPLACE INTO proposal (one, version, promised, accepted) VALUES (1, ?, ?, ?)", proposal.version, JSON.stringify(proposal.promised), JSON.stringify(proposal.accepted.t === "some" ? [proposal.accepted.value] : [])),
        );
      },
      spent: this.database.spent,
    },
    replies: none, // every message is naturally idempotent
    observe: (stepped) => this.noted(stepped),
    faults: injecting,
    build: buildId,
    sink: sinkServed,
    now: Date.now,
  });

  // What the application says about a step, beside the library's own `rpc.served` line. A read is not a transition.
  private noted(stepped: Stepped): void {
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
  }

  // The wire method: every message this object takes arrives here (src/rpc, docs/rpc.md).
  // One invocation like every other object's: its cost travels back in the library's facts (`rpc.served`
  // has the call's own fields), and its wide event is written by `invoked`.
  rpc(call: unknown): Promise<Wire> {
    return invoked({ ctx: this.ctx, object: "FlagReplicaDO", method: "rpc", work: () => this.server.handle(call), outcome: (wire) => wire.t, identity: () => ({}), carry: uncarried });
  }

  // The runtime may run `rpc` again when it cannot tell whether a call arrived. That is sound because every
  // message kind of this protocol is naturally idempotent (docs/rpc.md).
  static {
    retryable(this.prototype.rpc);
  }
}
