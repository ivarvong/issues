// FlagReplicaDO: one of three replicas of the global feature-flag ruleset (flags-0, flags-1, flags-2; see
// docs/flags.md). It holds one row and decides nothing about flags: a thin shell over `storeStep` in
// core/flags.ts. Request paths never call it: they read the ruleset through ConfigEntry's cache.
// Both methods are idempotent and marked retryable. A replica that was never written answers the empty
// ruleset (version 0), which is every flag at its default.
import { DurableObject } from "cloudflare:workers";
import { retryable } from "cloudflare:durable-objects";
import type { Decoder } from "../core/decode.ts";
import { int, jsonOf, object, str } from "../core/decode.ts";
import * as F from "../core/flags.ts";
import { getOr, none, option } from "../core/option.ts";
import type { Outcome, Touch, Touched } from "../core/types.ts";
import { annotate } from "../telemetry.ts";
import { hasTable, one } from "./sql.ts";

const DDL = "CREATE TABLE IF NOT EXISTS ruleset (one INTEGER PRIMARY KEY CHECK (one = 1), version INTEGER NOT NULL, change_id TEXT NOT NULL, flags TEXT NOT NULL)";
const rowOf: Decoder<F.Ruleset> = object({ version: int, change_id: str, flags: jsonOf(F.rulesOf) });

// `ruleset`: what the replica holds now, after the call.
export type ReplicaReply = Readonly<{ outcome: Outcome; ruleset: F.Ruleset; touched: Touched }>;

export class FlagReplicaDO extends DurableObject {
  private self(replica: string): Touch {
    return { cls: "config", name: getOr(option(this.ctx.id.name), replica), via: "direct" };
  }

  // Reading a replica that was never written writes nothing.
  private held(): F.Ruleset {
    const sql = this.ctx.storage.sql;
    return getOr(hasTable(sql, "ruleset") ? one({ sql, decoder: rowOf, query: "SELECT version, change_id, flags FROM ruleset", bindings: [] }) : none, F.EMPTY_RULESET);
  }

  read(i: Readonly<{ replica: string }>): ReplicaReply {
    return { outcome: "ok", ruleset: this.held(), touched: [this.self(i.replica)] };
  }

  // Keep the greater of what is held and what is offered, by (version, change_id). The same store again, an
  // older one arriving late, or two at once all leave the replica holding the greatest it was ever offered.
  // An offer over the size cap is not taken: the operator API never sends one.
  store(i: Readonly<{ replica: string; ruleset: F.Ruleset }>): ReplicaReply {
    const sql = this.ctx.storage.sql;
    const flags = JSON.stringify(i.ruleset.flags);
    const fits = flags.length <= F.FLAG_LIMITS.ruleset_bytes;
    const taken = this.ctx.storage.transactionSync(() => {
      const before = this.held();
      const after = fits ? F.storeStep(before, i.ruleset) : before;
      (after === before ? [] : [after]).forEach((next) => {
        sql.exec(DDL);
        sql.exec("INSERT OR REPLACE INTO ruleset (one, version, change_id, flags) VALUES (1, ?, ?, ?)", next.version, next.change_id, flags);
      });
      return { ruleset: after, stored: after !== before };
    });
    annotate("flags.transition", { method: "store", outcome: taken.stored ? "stored" : fits ? "kept" : "too_large", "flags.version": taken.ruleset.version, "flags.offered": i.ruleset.version });
    return { outcome: "ok", ruleset: taken.ruleset, touched: [this.self(i.replica)] };
  }

  // Both methods are idempotent: the runtime may run one again when it cannot tell whether a call arrived.
  static {
    const p = this.prototype;
    retryable(p.read, p.store);
  }
}
