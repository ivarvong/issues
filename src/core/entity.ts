// Transitions for IssueDO and NamespaceDO (virtual actor / aggregate), including index sync
// (transactional outbox) and re-homing (lazy shard migration).
//
//   step(state, message, env) -> { state, effects, reply }
//
// The shell applies `store*` effects in one synchronous transaction, then fires `call_shard` effects and
// feeds each answer (or its timeout) back as a `shard_reply` message.
//
// Three explicit machines live here.
//
// 1. Lifecycle (durable):   absent --create--> live.   Nothing leaves `live`. Identity never changes.
//
// 2. Placement (durable): which shards may hold this entity's row. Write-ahead: a shard is recorded here
//    BEFORE it is sent a row, so rows can exist only in {home, stray} whatever is lost or crashes.
//
//      unplaced            no shard may hold a row
//      homed               the home may hold a row
//      homed_with_stray    the home, and one other shard (a re-home target, or the previous home)
//      stray_only          the home refused the row; a stray is still to be removed
//
// 3. Activity (volatile, lost on eviction): at most one shard call in flight.
//
//      activity      answer    placement change             next
//      -----------   -------   --------------------------   -----------------------------------
//      idle          -         -                            drive
//      put_home      acked     indexed := sent              drive
//      put_home      refused   drop home                    adopt next candidate as home, or idle
//      put_home      unknown   stray := target (first)      put_stray to target, or idle
//      put_stray     acked     home := stray, stray := old  drive (removes the old home's row)
//      put_stray     refused   drop stray                   put_stray to next target, or idle
//      put_stray     unknown   -                            idle (stray stays recorded)
//      remove_stray  gone      drop stray                   drive
//      remove_stray  unknown   -                            idle
//
//    drive (only from idle): behind -> put_home (adopting a candidate when there is no home);
//    current with a stray -> remove_stray; otherwise stay idle. It runs after every request: this is
//    the only repair mechanism.
//
// Every request carries an `op` id. A request whose `op` equals the last applied one is a replay
// (the runtime re-ran a retryable RPC): it answers from current state and changes nothing.

import type { Option } from "./option.ts";
import { getOr, head, is, match, none, some } from "./option.ts";
import type { Fail, Outcome, Row } from "./types.ts";

// ---- data --------------------------------------------------------------------------------------------

export type Identity = Readonly<{
  acc: string;
  ns: string; // normalized
  id: string; // normalized issue key, or the normalized namespace name for a namespace
  display: string; // casing as given at create, display only
  create_token: string;
  creator: string;
  created_at: number;
}>;

export type IssueState = "open" | "closed";
export type IssueData = Readonly<{
  t: "issue";
  title: string;
  body: string;
  state: IssueState;
  labels: readonly string[];
  assignee: Option<string>;
  comment_count: number;
  next_comment_seq: number;
}>;
// list_max_age: seconds a list of this namespace's issues may be served from cache. 0 by default.
export type NsData = Readonly<{ t: "ns"; archived: boolean; list_max_age: number }>;
export type Data = IssueData | NsData;

export type Placement =
  | Readonly<{ t: "unplaced" }>
  | Readonly<{ t: "homed"; home: string }>
  | Readonly<{ t: "homed_with_stray"; home: string; stray: string }>
  | Readonly<{ t: "stray_only"; stray: string }>;

// The outbox.
export type Sync = Readonly<{ revision: number; indexed_revision: number; placement: Placement }>;

export type Live = Readonly<{
  t: "live";
  identity: Identity;
  data: Data;
  updated_at: number;
  last_op: string;
  sync: Sync;
}>;
export type Entity = Readonly<{ t: "absent" }> | Live;

export type Activity =
  | Readonly<{ t: "idle" }>
  | Readonly<{ t: "put_home"; shard: string; revision: number; rest: readonly string[] }>
  | Readonly<{ t: "put_stray"; shard: string; revision: number; rest: readonly string[] }>
  | Readonly<{ t: "remove_stray"; shard: string; revision: number }>;

export type State = Readonly<{ entity: Entity; activity: Activity; candidates: readonly string[] }>;

export const absent: Entity = { t: "absent" };
const idle: Activity = { t: "idle" };
// What an object knows when it wakes: its durable entity and nothing else.
export const recover = (entity: Entity): State => ({ entity, activity: idle, candidates: [] });

export type Comment = Readonly<{
  seq: number;
  op: string; // the request that added it: makes a retried add return the same comment
  author: string;
  body: string;
  created_at: number;
  updated_at: number;
}>;

export type IssueChange = Readonly<{
  t: "issue";
  title: Option<string>;
  body: Option<string>;
  state: Option<IssueState>;
  labels: Option<readonly string[]>;
  assignee: Option<Option<string>>;
}>;
export type NsChange = Readonly<{ t: "ns"; archived: Option<boolean>; list_max_age: Option<number> }>;
export type Change = IssueChange | NsChange;

export type ShardResult = Outcome | "error"; // "error": exception or timeout, the result is unknown

export type Msg =
  | Readonly<{
      t: "create";
      address_ok: boolean; // the shell recomputed its own name from acc/ns/id and compared ids
      identity: Omit<Identity, "created_at">;
      data: Data;
      shards: readonly string[];
    }>
  | Readonly<{ t: "get" }>
  | Readonly<{ t: "patch"; op: string; if_revision: Option<number>; change: Change; shards: readonly string[] }>
  | Readonly<{ t: "comment_add"; op: string; author: string; body: string; replay: Option<Comment> }>
  | Readonly<{ t: "comment_edit"; op: string; body: string; existing: Option<Comment> }>
  | Readonly<{ t: "comment_remove"; op: string; existing: Option<Comment> }>
  | Readonly<{ t: "ensure_indexed"; shards: readonly string[] }>
  | Readonly<{ t: "shard_reply"; op: "put" | "remove"; shard: string; revision: number; result: ShardResult }>;

export type Effect =
  | Readonly<{ t: "store_identity"; identity: Identity }>
  | Readonly<{ t: "store"; live: Live }>
  | Readonly<{ t: "store_comment"; comment: Comment }>
  | Readonly<{ t: "delete_comment"; seq: number }>
  | Readonly<{ t: "call_shard"; op: "put"; role: "home" | "rehome"; shard: string; row: Row }>
  | Readonly<{ t: "call_shard"; op: "remove"; shard: string; id: string; revision: number }>;

export type Reply =
  | Readonly<{ t: "none" }>
  | Readonly<{ t: "fail"; outcome: Fail }>
  // `wait`: the revision the caller should wait to see indexed (awaited put), or none to answer at once.
  | Readonly<{ t: "entity"; created: boolean; live: Live; wait: Option<number> }>
  | Readonly<{ t: "comment"; comment: Comment }>
  | Readonly<{ t: "removed" }>;

export type Env = Readonly<{ now: number }>;
export type Step = Readonly<{ state: State; effects: readonly Effect[]; reply: Reply }>;

// ---- placement ---------------------------------------------------------------------------------------

export const homeOf = (p: Placement): Option<string> => {
  switch (p.t) {
    case "homed":
    case "homed_with_stray":
      return some(p.home);
    case "unplaced":
    case "stray_only":
      return none;
  }
};

export const strayOf = (p: Placement): Option<string> => {
  switch (p.t) {
    case "homed_with_stray":
    case "stray_only":
      return some(p.stray);
    case "unplaced":
    case "homed":
      return none;
  }
};

// The one constructor: a stray equal to the home is just the home.
export const placement = (home: Option<string>, stray: Option<string>): Placement =>
  match(home, {
    some: (h) =>
      match(stray, {
        some: (s): Placement => (s === h ? { t: "homed", home: h } : { t: "homed_with_stray", home: h, stray: s }),
        none: (): Placement => ({ t: "homed", home: h }),
      }),
    none: () =>
      match(stray, {
        some: (s): Placement => ({ t: "stray_only", stray: s }),
        none: (): Placement => ({ t: "unplaced" }),
      }),
  });

// ---- rows --------------------------------------------------------------------------------------------

export const toRow = (l: Live): Row => {
  const base = {
    id: l.identity.id,
    display_id: l.identity.display,
    revision: l.sync.revision,
    created_at: l.identity.created_at,
    updated_at: l.updated_at,
    creator: l.identity.creator,
  };
  switch (l.data.t) {
    case "issue":
      return {
        ...base,
        state: l.data.state,
        title: l.data.title,
        assignee: l.data.assignee,
        comment_count: l.data.comment_count,
        labels: l.data.labels,
      };
    case "ns":
      return {
        ...base,
        state: l.data.archived ? "archived" : "active",
        title: l.identity.display,
        assignee: none,
        comment_count: 0,
        labels: [],
      };
  }
};

export const isIndexed = (l: Live, revision: number): boolean => l.sync.indexed_revision >= revision;

// ---- index sync --------------------------------------------------------------------------------------

type Out = Readonly<{ state: State; effects: readonly Effect[] }>;

const store = (live: Live): Effect => ({ t: "store", live });
const place = (l: Live, p: Placement): Live => ({ ...l, sync: { ...l.sync, placement: p } });
const stop = (s: State, l: Live, effects: readonly Effect[]): Out => ({
  state: { ...s, entity: l, activity: idle },
  effects,
});

const putHome = (s: State, l: Live, shard: string, rest: readonly string[], effects: readonly Effect[]): Out => ({
  state: { ...s, entity: l, activity: { t: "put_home", shard, revision: l.sync.revision, rest } },
  effects: [...effects, { t: "call_shard", op: "put", role: "home", shard, row: toRow(l) }],
});

// No home: adopt the next candidate as home, durably, then send.
const adopt = (s: State, l: Live, rest: readonly string[], effects: readonly Effect[]): Out =>
  match(head(rest), {
    none: () => stop(s, l, effects),
    some: (shard) => {
      const next = place(l, placement(some(shard), strayOf(l.sync.placement)));
      return putHome(s, next, shard, rest.slice(1), [...effects, store(next)]);
    },
  });

// The home did not confirm and may hold an older row. Offer the row to another shard.
// With a stray already recorded, only that shard is eligible: a second stray could not be recorded.
const rehome = (s: State, l: Live, home: string, rest: readonly string[], effects: readonly Effect[]): Out => {
  const eligible = rest.filter((c) => c !== home);
  const recorded = strayOf(l.sync.placement);
  return match(recorded.t === "some" ? recorded : head(eligible), {
    none: () => stop(s, l, effects),
    some: (target) => {
      const next = place(l, placement(some(home), some(target)));
      return {
        state: {
          ...s,
          entity: next,
          activity: {
            t: "put_stray",
            shard: target,
            revision: next.sync.revision,
            rest: eligible.filter((c) => c !== target),
          },
        },
        effects: [
          ...effects,
          store(next),
          { t: "call_shard", op: "put", role: "rehome", shard: target, row: toRow(next) },
        ],
      };
    },
  });
};

const driveLive = (s: State, l: Live, effects: readonly Effect[]): Out =>
  l.sync.indexed_revision < l.sync.revision
    ? match(homeOf(l.sync.placement), {
        some: (home) =>
          putHome(
            s,
            l,
            home,
            s.candidates.filter((c) => c !== home),
            effects,
          ),
        none: () => adopt(s, l, s.candidates, effects),
      })
    : match(strayOf(l.sync.placement), {
        some: (stray): Out => ({
          state: { ...s, activity: { t: "remove_stray", shard: stray, revision: l.sync.revision } },
          effects: [
            ...effects,
            { t: "call_shard", op: "remove", shard: stray, id: l.identity.id, revision: l.sync.revision },
          ],
        }),
        none: (): Out => ({ state: s, effects }),
      });

const drive = (s: State, effects: readonly Effect[]): Out =>
  s.entity.t === "live" && s.activity.t === "idle" ? driveLive(s, s.entity, effects) : { state: s, effects };

type Verdict = "acked" | "refused" | "unknown";
const verdict = (r: ShardResult): Verdict => {
  switch (r) {
    case "ok":
    case "stale_revision": // the shard already holds this revision or a later one
      return "acked";
    case "busy":
    case "sealed": // only answered for a new id: the shard holds no row
      return "refused";
    case "error":
    case "conflict":
    case "not_found":
    case "precondition_failed":
    case "archived":
      return "unknown";
  }
};

const indexed = (l: Live, revision: number, p: Placement): Live => ({
  ...l,
  sync: { ...l.sync, indexed_revision: Math.max(l.sync.indexed_revision, revision), placement: p },
});

const onPutHome = (s: State, l: Live, a: Extract<Activity, { t: "put_home" }>, v: Verdict): Out => {
  switch (v) {
    case "acked": {
      const next = indexed(l, a.revision, l.sync.placement);
      return drive({ ...s, entity: next }, [store(next)]);
    }
    case "refused": {
      const next = place(l, placement(none, strayOf(l.sync.placement)));
      return adopt(s, next, a.rest, [store(next)]);
    }
    case "unknown":
      return rehome(s, l, a.shard, a.rest, []);
  }
};

const onPutStray = (s: State, l: Live, a: Extract<Activity, { t: "put_stray" }>, v: Verdict): Out => {
  const home = homeOf(l.sync.placement);
  switch (v) {
    case "acked": {
      // Swap: the target becomes home and the old home becomes the stray to remove.
      const next = indexed(l, a.revision, placement(some(a.shard), home));
      return drive({ ...s, entity: next }, [store(next)]);
    }
    case "refused": {
      const next = place(l, placement(home, none));
      return match(home, {
        some: (h) => rehome(s, next, h, a.rest, [store(next)]),
        none: () => stop(s, next, [store(next)]),
      });
    }
    case "unknown":
      return stop(s, l, []);
  }
};

const onRemoveStray = (s: State, l: Live, result: ShardResult): Out => {
  switch (result) {
    case "ok":
    case "not_found": {
      const next = place(l, placement(homeOf(l.sync.placement), none));
      return drive({ ...s, entity: next }, [store(next)]);
    }
    case "error":
    case "conflict":
    case "precondition_failed":
    case "busy":
    case "sealed":
    case "stale_revision":
    case "archived":
      return stop(s, l, []);
  }
};

type ShardReply = Extract<Msg, { t: "shard_reply" }>;

// A reply to a call this incarnation did not make (sent before a crash) is ignored.
const answers = (a: Activity, m: ShardReply): boolean => {
  switch (a.t) {
    case "idle":
      return false;
    case "put_home":
    case "put_stray":
      return m.op === "put" && m.shard === a.shard && m.revision === a.revision;
    case "remove_stray":
      return m.op === "remove" && m.shard === a.shard && m.revision === a.revision;
  }
};

const settle = (s: State, l: Live, a: Activity, m: ShardReply): Out => {
  const settled: State = { ...s, activity: idle };
  switch (a.t) {
    case "idle":
      return { state: s, effects: [] };
    case "put_home":
      return onPutHome(settled, l, a, verdict(m.result));
    case "put_stray":
      return onPutStray(settled, l, a, verdict(m.result));
    case "remove_stray":
      return onRemoveStray(settled, l, m.result);
  }
};

const onShardReply = (s: State, m: ShardReply): Out =>
  s.entity.t === "live" && answers(s.activity, m) ? settle(s, s.entity, s.activity, m) : { state: s, effects: [] };

// ---- requests ----------------------------------------------------------------------------------------

const replying = (out: Out, reply: Reply): Step => ({ ...out, reply });
const failing = (s: State, outcome: Fail): Step => replying(drive(s, []), { t: "fail", outcome });
const showing = (s: State, live: Live, wait: Option<number>): Step =>
  replying(drive(s, []), { t: "entity", created: false, live, wait });

const sameLabels = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

type Applied = Readonly<{ t: "mismatch" }> | Readonly<{ t: "same" }> | Readonly<{ t: "changed"; data: Data; listed: boolean }>;

const applyIssue = (d: IssueData, c: IssueChange): Applied => {
  const data: IssueData = {
    ...d,
    title: getOr(c.title, d.title),
    body: getOr(c.body, d.body),
    state: getOr(c.state, d.state),
    labels: getOr(c.labels, d.labels),
    assignee: getOr(c.assignee, d.assignee),
  };
  const listed =
    data.title !== d.title ||
    data.state !== d.state ||
    getOr(data.assignee, "") !== getOr(d.assignee, "") ||
    data.assignee.t !== d.assignee.t ||
    !sameLabels(data.labels, d.labels);
  return listed || data.body !== d.body ? { t: "changed", data, listed } : { t: "same" };
};

const applyNs = (d: NsData, c: NsChange): Applied => {
  const archived = getOr(c.archived, d.archived);
  const list_max_age = getOr(c.list_max_age, d.list_max_age);
  return archived === d.archived && list_max_age === d.list_max_age
    ? { t: "same" }
    : { t: "changed", data: { ...d, archived, list_max_age }, listed: archived !== d.archived };
};

const apply = (d: Data, c: Change): Applied => {
  switch (d.t) {
    case "issue":
      return c.t === "issue" ? applyIssue(d, c) : { t: "mismatch" };
    case "ns":
      return c.t === "ns" ? applyNs(d, c) : { t: "mismatch" };
  }
};

const bump = (l: Live, data: Data, op: string, now: number): Live => ({
  ...l,
  data,
  updated_at: now,
  last_op: op,
  sync: { ...l.sync, revision: l.sync.revision + 1 },
});

type Create = Extract<Msg, { t: "create" }>;
const born = (m: Create, env: Env): Live => ({
  t: "live",
  identity: { ...m.identity, created_at: env.now },
  data: m.data,
  updated_at: env.now,
  last_op: m.identity.create_token,
  sync: { revision: 1, indexed_revision: 0, placement: { t: "unplaced" } },
});

const create = (s0: State, m: Create, env: Env): Step => {
  const s: State = { ...s0, candidates: m.shards };
  switch (s.entity.t) {
    case "live":
      // A second create never alters identity: the same token is idempotent, another token conflicts.
      return !m.address_ok || s.entity.identity.create_token !== m.identity.create_token
        ? failing(m.address_ok ? s : s0, "conflict")
        : replying(drive(s, []), { t: "entity", created: false, live: s.entity, wait: some(s.entity.sync.revision) });
    case "absent": {
      const live = born(m, env);
      // Entity first, index second: identity and state are stored before any shard call is emitted.
      return m.address_ok
        ? replying(drive({ ...s, entity: live }, [{ t: "store_identity", identity: live.identity }, store(live)]), {
            t: "entity",
            created: true,
            live,
            wait: some(1),
          })
        : { state: s0, effects: [], reply: { t: "fail", outcome: "conflict" } };
    }
  }
};

type Patch = Extract<Msg, { t: "patch" }>;
const patchLive = (s: State, l: Live, m: Patch, env: Env): Step => {
  const a: Applied = apply(l.data, m.change);
  const replayed = l.last_op === m.op;
  const stale = !replayed && m.if_revision.t === "some" && m.if_revision.value !== l.sync.revision;
  switch (a.t) {
    case "mismatch":
      return failing(s, "conflict");
    case "same":
      return stale ? failing(s, "precondition_failed") : showing(s, l, some(l.sync.revision));
    case "changed": {
      const live = bump(l, a.data, m.op, env.now);
      const stored: State = { ...s, entity: live };
      return replayed
        ? showing(s, l, some(l.sync.revision))
        : stale
          ? failing(s, "precondition_failed")
          : a.listed
            ? replying(drive(stored, [store(live)]), {
                t: "entity",
                created: false,
                live,
                wait: some(live.sync.revision),
              })
            : // A body-only patch changes nothing listed: commit and return. A later request syncs the revision.
              { state: stored, effects: [store(live)], reply: { t: "entity", created: false, live, wait: none } };
    }
  }
};

type CommentAdd = Extract<Msg, { t: "comment_add" }>;
const commentAdd = (s: State, l: Live, d: IssueData, m: CommentAdd, env: Env): Step =>
  match(m.replay, {
    some: (comment) => replying(drive(s, []), { t: "comment", comment }),
    none: () => {
      const comment: Comment = {
        seq: d.next_comment_seq,
        op: m.op,
        author: m.author,
        body: m.body,
        created_at: env.now,
        updated_at: env.now,
      };
      const live = bump(
        l,
        { ...d, comment_count: d.comment_count + 1, next_comment_seq: d.next_comment_seq + 1 },
        m.op,
        env.now,
      );
      return replying(drive({ ...s, entity: live }, [store(live), { t: "store_comment", comment }]), {
        t: "comment",
        comment,
      });
    },
  });

type CommentRemove = Extract<Msg, { t: "comment_remove" }>;
const commentRemove = (s: State, l: Live, d: IssueData, m: CommentRemove, env: Env): Step =>
  match(m.existing, {
    some: (c) => {
      const live = bump(l, { ...d, comment_count: d.comment_count - 1 }, m.op, env.now);
      return replying(drive({ ...s, entity: live }, [store(live), { t: "delete_comment", seq: c.seq }]), {
        t: "removed",
      });
    },
    none: () => (l.last_op === m.op ? replying(drive(s, []), { t: "removed" }) : failing(s, "not_found")),
  });

// Requests to a live issue. Comments belong to issues only.
const onLive = (s: State, l: Live, m: Exclude<Msg, Create | ShardReply>, env: Env): Step => {
  switch (m.t) {
    case "get":
      return showing(s, l, none);
    case "ensure_indexed":
      return showing({ ...s, candidates: m.shards }, l, some(l.sync.revision));
    case "patch":
      return patchLive({ ...s, candidates: m.shards }, l, m, env);
    case "comment_add":
      return l.data.t === "issue" ? commentAdd(s, l, l.data, m, env) : failing(s, "conflict");
    case "comment_remove":
      return l.data.t === "issue" ? commentRemove(s, l, l.data, m, env) : failing(s, "conflict");
    case "comment_edit":
      // Nothing listed changes: no revision bump. Setting the same body twice is naturally idempotent.
      return match(m.existing, {
        some: (c) => {
          const comment: Comment = { ...c, body: m.body, updated_at: c.body === m.body ? c.updated_at : env.now };
          return replying(drive(s, [{ t: "store_comment", comment }]), { t: "comment", comment });
        },
        none: () => failing(s, "not_found"),
      });
  }
};

export const step = (s: State, m: Msg, env: Env): Step => {
  switch (m.t) {
    case "shard_reply":
      return replying(onShardReply(s, m), { t: "none" });
    case "create":
      return create(s, m, env);
    case "get":
    case "ensure_indexed":
    case "patch":
    case "comment_add":
    case "comment_edit":
    case "comment_remove":
      return s.entity.t === "live"
        ? onLive(s, s.entity, m, env)
        : { state: s, effects: [], reply: { t: "fail", outcome: "not_found" } };
  }
};

export const hasStray = (l: Live): boolean => strayOf(l.sync.placement).t === "some";
export const isHome = (l: Live, shard: string): boolean => is(homeOf(l.sync.placement), shard);
