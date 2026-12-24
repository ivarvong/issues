// Transitions for IssueDO and NamespaceDO (virtual actor / aggregate), including index sync
// (transactional outbox).
//
//   step(state, message, env) -> { state, effects, reply }
//
// The shell applies `store*` effects in one synchronous transaction, then fires the `call_shard` effect and
// feeds its answer (or its timeout) back as a `shard_reply` message.
//
// Three explicit machines live here.
//
// 1. Lifecycle (durable):   absent --create--> live.   Nothing leaves `live`. Identity never changes.
//
// 2. Home (durable):        none --first sync--> some(shard).   Chosen once, never changed. It is recorded
//    BEFORE the shard is sent a row, so a row for this entity can exist on that one shard only.
//
// 3. Activity (volatile, lost on eviction): at most one shard call in flight.
//
//      idle     --behind (indexed_revision < revision)--> putting
//      putting  --acked-->    idle, indexed := sent; then again if a newer revision was committed meanwhile
//      putting  --unknown-->  idle. The next request to this entity sends again, to the same shard.
//
// There is no other repair mechanism and no second shard: a put that fails leaves the entity correct and its
// list row behind, and the write's response says so (`indexed: false`).
//
// Every write carries an `op` id (the client's Idempotency-Key, or a random one). The entity keeps a bounded
// log of the ops it has applied (LIMITS.op_log of them; the shell stores it and says whether it has `seen`
// this one). A patch whose op is in the log is a replay: it answers from current state and changes nothing,
// whatever was written in between. Older than the log, an op is new again: the bound is the contract.

import type { Option } from "./option.ts";
import type { Place } from "./token.ts";
import { getOr, head, is, match, none, some } from "./option.ts";
import { LIMITS } from "./pool.ts";
import type { Fail, Outcome, Row } from "./types.ts";

// ---- data --------------------------------------------------------------------------------------------

export type Identity = Readonly<{
  account_id: string;
  // An issue: the namespace it is in, and with the key its address. A namespace: its own ID, minted by its first
  // create and kept for good. Everything in the namespace is addressed by it.
  namespace_id: string;
  // Normalized. A namespace's is its address. An issue's is what its namespace was called when it was created:
  // a label for logs and events, never an answer and never an address.
  namespace: string;
  id: string; // normalized issue key, or the normalized namespace name for a namespace
  display: string; // casing as given at create, display only
  create_token: string;
  create_hash: string; // of the create request: the same token with another request is refused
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
// `place`: where the namespace's issues and their index shards live. Set at create, never changed: an
// object cannot move, so changing it would leave every existing issue behind.
// `importing`: this namespace was made by an operator's import that has not been finished (docs/production.md).
// It takes no writes (it is archived while this lasts) and is not listed. Finishing the import ends it, and so
// does any ordinary change to the namespace. It never comes back.
export type NamespaceData = Readonly<{ t: "namespace"; archived: boolean; importing: boolean; place: Place }>;
export type Data = IssueData | NamespaceData;

// The outbox. `home` is the one shard that lists this entity.
export type Sync = Readonly<{ revision: number; indexed_revision: number; home: Option<string> }>;

export type Live = Readonly<{
  t: "live";
  identity: Identity;
  data: Data;
  updated_at: number;
  last_op: string;
  sync: Sync;
}>;
export type Entity = Readonly<{ t: "absent" }> | Live;

export type Activity = Readonly<{ t: "idle" }> | Readonly<{ t: "putting"; shard: string; revision: number }>;

export type State = Readonly<{ entity: Entity; activity: Activity; candidates: readonly string[] }>;

export const absent: Entity = { t: "absent" };
const idle: Activity = { t: "idle" };
// What an object knows when it wakes: its durable entity and nothing else.
export const recover = (entity: Entity): State => ({ entity, activity: idle, candidates: [] });

export type Comment = Readonly<{
  seq: number;
  op: string; // the request that added it: makes a retried add return the same comment
  hash: string; // of that request
  author: string;
  body: string;
  created_at: number;
  updated_at: number;
}>;

// One page of comments, cut from the comments that follow the cursor, in order, with the UTF-8 size of each
// body: at most `limit` of them and at most `max_bytes` of body text, and never fewer than one when one was
// fetched (a first comment longer than the cap is a page by itself). `more`: comments follow the page. The
// shell fetches `limit + 1`, so a page that is full by count still knows.
export type SizedComment = Readonly<{ comment: Comment; bytes: number }>;
export type CommentPage = Readonly<{ comments: readonly Comment[]; more: boolean }>;
export const commentPage = ({ fetched, limit, max_bytes }: Readonly<{ fetched: readonly SizedComment[]; limit: number; max_bytes: number }>): CommentPage => {
  const cut = fetched.reduce<Readonly<{ comments: readonly Comment[]; bytes: number; open: boolean }>>(
    (page, next) => {
      const fits = page.open && page.comments.length < limit && (page.comments.length === 0 || page.bytes + next.bytes <= max_bytes);
      return fits ? { comments: [...page.comments, next.comment], bytes: page.bytes + next.bytes, open: true } : { ...page, open: false };
    },
    { comments: [], bytes: 0, open: true },
  );
  return { comments: cut.comments, more: fetched.length > cut.comments.length };
};

export type IssueChange = Readonly<{
  t: "issue";
  title: Option<string>;
  body: Option<string>;
  state: Option<IssueState>;
  labels: Option<readonly string[]>;
  assignee: Option<Option<string>>;
}>;
export type NamespaceChange = Readonly<{ t: "namespace"; archived: Option<boolean> }>;
export type Change = IssueChange | NamespaceChange;

export type ShardResult = Outcome | "error"; // "error": exception or timeout, the result is unknown

export type Msg =
  | Readonly<{
      t: "create";
      address_ok: boolean; // the shell recomputed its own name from account/namespace/id and compared ids
      identity: Omit<Identity, "created_at">;
      data: Data;
      shards: readonly string[];
    }>
  // An operator's import: the entity as another deployment held it, its times and revision included. It creates
  // and never overwrites: like a create, it is claimed by its token.
  | Readonly<{ t: "import"; address_ok: boolean; identity: Identity; data: Data; updated_at: number; revision: number; shards: readonly string[] }>
  // Comments of an issue the same import made, as they were: taken only while nothing else has written to it.
  | Readonly<{ t: "import_comments"; token: string; comments: readonly Comment[] }>
  // The end of a namespace's import: it takes the state it had, and is listed.
  | Readonly<{ t: "import_finish"; token: string; archived: boolean; shards: readonly string[] }>
  | Readonly<{ t: "get" }>
  | Readonly<{ t: "alarm" }> // the retry timer fired
  | Readonly<{ t: "patch"; op: string; hash: string; seen: boolean; if_revision: Option<number>; change: Change; shards: readonly string[] }>
  | Readonly<{ t: "comment_add"; op: string; hash: string; author: string; body: string; replay: Option<Comment> }>
  | Readonly<{ t: "comment_edit"; op: string; body: string; existing: Option<Comment> }>
  | Readonly<{ t: "comment_remove"; op: string; seq: number; existing: Option<Comment> }>
  | Readonly<{ t: "shard_reply"; shard: string; revision: number; result: ShardResult }>;

export type Effect =
  | Readonly<{ t: "store_identity"; identity: Identity }>
  | Readonly<{ t: "store"; live: Live }>
  | Readonly<{ t: "store_op"; op: string; hash: string }>
  | Readonly<{ t: "store_comment"; comment: Comment }>
  | Readonly<{ t: "delete_comment"; seq: number }>
  | Readonly<{ t: "call_shard"; shard: string; row: Row }>
  // The retry timer (a Durable Object alarm). Armed whenever a put leaves, cancelled when the index has
  // caught up. If the put's answer never comes (lost, timed out, or this object was evicted), the timer
  // fires and the put is sent again. The only state it needs is already stored: revision > indexed_revision.
  | Readonly<{ t: "retry_at"; at: number }>
  | Readonly<{ t: "retry_cancel" }>;

export type Reply =
  | Readonly<{ t: "none" }>
  | Readonly<{ t: "fail"; outcome: Fail }>
  // `wait`: the revision the caller should wait to see indexed (awaited put), or none to answer at once.
  | Readonly<{ t: "entity"; created: boolean; live: Live; wait: Option<number> }>
  | Readonly<{ t: "comment"; comment: Comment }>
  | Readonly<{ t: "removed" }>;

export type Env = Readonly<{ now: number }>;
export type Step = Readonly<{ state: State; effects: readonly Effect[]; reply: Reply }>;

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
    case "namespace":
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

// Bounded retries with no counter: the wait before the next attempt is the age of the unlisted change
// (so waits double: 1 s, 2 s, 4 s, ...), and past the horizon no timer is armed at all. After that the row
// is sent only when something touches the entity.
export const retryAt = (l: Live, now: number): Option<number> => {
  const age = Math.max(0, now - l.updated_at);
  return age > LIMITS.retry_horizon_ms ? none : some(now + LIMITS.rpc_shard_write_ms + Math.max(LIMITS.retry_first_ms, age));
};

const putTo = ({ state: s, live: l, shard, effects, env }: Readonly<{ state: State; live: Live; shard: string; effects: readonly Effect[]; env: Env }>): Out => ({
  state: { ...s, entity: l, activity: { t: "putting", shard, revision: l.sync.revision } },
  effects: [
    ...effects,
    { t: "call_shard", shard, row: toRow(l) },
    ...match(retryAt(l, env.now), { some: (at): readonly Effect[] => [{ t: "retry_at", at }], none: () => [] }),
  ],
});

// A namespace whose import is not finished is not listed: nothing of it is sent.
const listable = (l: Live): boolean => l.data.t === "issue" || !l.data.importing;
// Behind and idle: send the row home. With no home yet, take the first candidate and record it first.
const driveLive = ({ state: s, live: l, effects, env }: Readonly<{ state: State; live: Live; effects: readonly Effect[]; env: Env }>): Out =>
  l.sync.indexed_revision >= l.sync.revision || !listable(l)
    ? { state: s, effects }
    : match(l.sync.home, {
        some: (home) => putTo({ state: s, live: l, shard: home, effects, env }),
        none: () =>
          match(head(s.candidates), {
            none: (): Out => ({ state: s, effects }),
            some: (shard) => {
              const homed: Live = { ...l, sync: { ...l.sync, home: some(shard) } };
              // One store per step: this one holds everything an earlier store of this step held, and the home.
              return putTo({ state: s, live: homed, shard, effects: [...effects.filter((e) => e.t !== "store"), store(homed)], env });
            },
          }),
      });

const drive = (s: State, effects: readonly Effect[], env: Env): Out =>
  s.entity.t === "live" && s.activity.t === "idle" ? driveLive({ state: s, live: s.entity, effects, env }) : { state: s, effects };

const acked = (r: ShardResult): boolean => {
  switch (r) {
    case "ok":
    case "stale_revision": // the shard already holds this revision or a later one
      return true;
    case "error":
    case "conflict":
    case "not_found":
    case "precondition_failed":
    case "archived":
    case "key_reused":
      return false;
  }
};

type ShardReply = Extract<Msg, { t: "shard_reply" }>;

// A reply to a call this incarnation did not make (sent before a crash) is ignored.
const onShardReply = (s: State, m: ShardReply, env: Env): Out => {
  const a = s.activity;
  const mine = s.entity.t === "live" && a.t === "putting" && a.shard === m.shard && a.revision === m.revision ? some(s.entity) : none;
  return match(mine, {
    none: (): Out => ({ state: s, effects: [] }),
    some: (l) => {
      const next: Live = { ...l, sync: { ...l.sync, indexed_revision: Math.max(l.sync.indexed_revision, m.revision) } };
      const caughtUp = next.sync.indexed_revision >= next.sync.revision;
      // Not acknowledged: stay behind and idle. The timer armed when the put left will send it again.
      return acked(m.result)
        ? drive({ ...s, entity: next, activity: idle }, [store(next), ...(caughtUp ? [{ t: "retry_cancel" } as const] : [])], env)
        : { state: { ...s, activity: idle }, effects: [] };
    },
  });
};

// ---- requests ----------------------------------------------------------------------------------------

const replying = (out: Out, reply: Reply): Step => ({ ...out, reply });
const failing = (s: State, outcome: Fail, env: Env): Step => replying(drive(s, [], env), { t: "fail", outcome });
const showing = ({ state: s, live, wait, env }: Readonly<{ state: State; live: Live; wait: Option<number>; env: Env }>): Step =>
  replying(drive(s, [], env), { t: "entity", created: false, live, wait });

const sameLabels = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

type Applied = Readonly<{ t: "mismatch" }> | Readonly<{ t: "same" }> | Readonly<{ t: "changed"; data: Data }>;

const applyIssue = (d: IssueData, c: IssueChange): Applied => {
  const data: IssueData = {
    ...d,
    title: getOr(c.title, d.title),
    body: getOr(c.body, d.body),
    state: getOr(c.state, d.state),
    labels: getOr(c.labels, d.labels),
    assignee: getOr(c.assignee, d.assignee),
  };
  const changed =
    data.title !== d.title ||
    data.body !== d.body ||
    data.state !== d.state ||
    getOr(data.assignee, "") !== getOr(d.assignee, "") ||
    data.assignee.t !== d.assignee.t ||
    !sameLabels(data.labels, d.labels);
  return changed ? { t: "changed", data } : { t: "same" };
};

const applyNamespace = (d: NamespaceData, c: NamespaceChange): Applied => {
  const archived = getOr(c.archived, d.archived);
  return archived === d.archived ? { t: "same" } : { t: "changed", data: { ...d, archived, importing: false } };
};

const apply = (d: Data, c: Change): Applied => {
  switch (d.t) {
    case "issue":
      return c.t === "issue" ? applyIssue(d, c) : { t: "mismatch" };
    case "namespace":
      return c.t === "namespace" ? applyNamespace(d, c) : { t: "mismatch" };
  }
};

const bump = ({ live: l, data, op, now }: Readonly<{ live: Live; data: Data; op: string; now: number }>): Live => ({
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
  sync: { revision: 1, indexed_revision: 0, home: none },
});

const create = (s0: State, m: Create, env: Env): Step => {
  const s: State = { ...s0, candidates: m.shards };
  switch (s.entity.t) {
    case "live":
      // A second create never alters identity: the same token is idempotent, another token conflicts.
      return !m.address_ok || s.entity.identity.create_token !== m.identity.create_token
        ? failing(m.address_ok ? s : s0, "conflict", env)
        : replying(drive(s, [], env), { t: "entity", created: false, live: s.entity, wait: some(s.entity.sync.revision) });
    case "absent": {
      const live = born(m, env);
      // Entity first, index second: identity and state are stored before any shard call is emitted.
      return m.address_ok
        ? replying(drive({ ...s, entity: live }, [{ t: "store_identity", identity: live.identity }, store(live)], env), {
            t: "entity",
            created: true,
            live,
            wait: some(1),
          })
        : { state: s0, effects: [], reply: { t: "fail", outcome: "conflict" } };
    }
  }
};

// ---- import --------------------------------------------------------------------------------------------
// `last_op` is the import's token until something else is written, so it says whether anything has been.
const untouched = (l: Live, token: string): boolean => l.identity.create_token === token && l.last_op === token;

type Import = Extract<Msg, { t: "import" }>;
const imported = (s0: State, m: Import, env: Env): Step => {
  const s: State = { ...s0, candidates: m.shards };
  switch (s.entity.t) {
    case "live":
      // The same import sent again answers with what is there. It also sends a row the index does not have: an
      // imported change is as old as it was, usually past the horizon of the retry timer (`retryAt`), so the
      // importer is what sends it again.
      return !m.address_ok || s.entity.identity.create_token !== m.identity.create_token
        ? failing(m.address_ok ? s : s0, "conflict", env)
        : replying(drive(s, [], env), { t: "entity", created: false, live: s.entity, wait: some(s.entity.sync.revision) });
    case "absent": {
      const live: Live = { t: "live", identity: m.identity, data: m.data, updated_at: m.updated_at, last_op: m.identity.create_token, sync: { revision: m.revision, indexed_revision: 0, home: none } };
      const wait = m.data.t === "namespace" && m.data.importing ? none : some(m.revision);
      return m.address_ok
        ? replying(drive({ ...s, entity: live }, [{ t: "store_identity", identity: live.identity }, store(live)], env), { t: "entity", created: true, live, wait })
        : { state: s0, effects: [], reply: { t: "fail", outcome: "conflict" } };
    }
  }
};

type ImportComments = Extract<Msg, { t: "import_comments" }>;
const importComments = ({ state: s, live: l, message: m, env }: Readonly<{ state: State; live: Live; message: ImportComments; env: Env }>): Step => {
  const next = l.data.t === "issue" ? l.data.next_comment_seq : 0;
  return untouched(l, m.token) && m.comments.every((c) => c.seq >= 1 && c.seq < next)
    ? replying(drive(s, m.comments.map((comment): Effect => ({ t: "store_comment", comment })), env), { t: "entity", created: false, live: l, wait: some(l.sync.revision) })
    : failing(s, "conflict", env);
};

type ImportFinish = Extract<Msg, { t: "import_finish" }>;
const importFinish = ({ state: s, live: l, message: m, env }: Readonly<{ state: State; live: Live; message: ImportFinish; env: Env }>): Step => {
  const d = l.data;
  // Finished already, to the same state: a retry. The revision does not move: this is the state it was exported in.
  const again = d.t === "namespace" && !d.importing;
  const live: Live = d.t === "namespace" ? { ...l, data: { ...d, archived: m.archived, importing: false } } : l;
  return d.t !== "namespace" || !untouched(l, m.token) || (again && d.archived !== m.archived)
    ? failing(s, "conflict", env)
    : replying(drive({ ...s, entity: live }, again ? [] : [store(live)], env), { t: "entity", created: false, live, wait: some(live.sync.revision) });
};

type Patch = Extract<Msg, { t: "patch" }>;
const patchLive = ({ state: s, live: l, message: m, env }: Readonly<{ state: State; live: Live; message: Patch; env: Env }>): Step => {
  const a: Applied = apply(l.data, m.change);
  // A replay is a key the patch log holds, and nothing else: `last_op` may be a comment's key, or a patch's
  // whose log entry has expired, and neither makes this patch one that was already applied.
  const replayed = m.seen;
  const stale = !replayed && m.if_revision.t === "some" && m.if_revision.value !== l.sync.revision;
  switch (a.t) {
    case "mismatch":
      return failing(s, "conflict", env);
    case "same":
      // A patch that changes nothing is still a request that was answered: its key is remembered, so the
      // same key with a different body is refused, not applied.
      return stale
        ? failing(s, "precondition_failed", env)
        : replayed
          ? showing({ state: s, live: l, wait: some(l.sync.revision), env })
          : replying(drive(s, [{ t: "store_op", op: m.op, hash: m.hash }], env), { t: "entity", created: false, live: l, wait: some(l.sync.revision) });
    case "changed": {
      // Every change sends the row: a list item always carries the entity's revision and updated_at.
      const live = bump({ live: l, data: a.data, op: m.op, now: env.now });
      return replayed
        ? showing({ state: s, live: l, wait: some(l.sync.revision), env })
        : stale
          ? failing(s, "precondition_failed", env)
          : replying(drive({ ...s, entity: live }, [store(live), { t: "store_op", op: m.op, hash: m.hash }], env), {
              t: "entity",
              created: false,
              live,
              wait: some(live.sync.revision),
            });
    }
  }
};

type CommentAdd = Extract<Msg, { t: "comment_add" }>;
const commentAdd = ({ state: s, live: l, data: d, message: m, env }: Readonly<{ state: State; live: Live; data: IssueData; message: CommentAdd; env: Env }>): Step =>
  match(m.replay, {
    some: (comment) => replying(drive(s, [], env), { t: "comment", comment }),
    none: () => {
      const comment: Comment = {
        seq: d.next_comment_seq,
        op: m.op,
        hash: m.hash,
        author: m.author,
        body: m.body,
        created_at: env.now,
        updated_at: env.now,
      };
      const live = bump({
        live: l,
        data: { ...d, comment_count: d.comment_count + 1, next_comment_seq: d.next_comment_seq + 1 },
        op: m.op,
        now: env.now,
      });
      return replying(drive({ ...s, entity: live }, [store(live), { t: "store_comment", comment }], env), {
        t: "comment",
        comment,
      });
    },
  });

type CommentRemove = Extract<Msg, { t: "comment_remove" }>;
// A seq is given once, counting up, and only a remove deletes a comment. So a seq below the next one with no
// comment under it was removed, and removing it again is a replay: answered as removed, nothing changes.
// A seq that was never given is not found.
export const removedBefore = (s: State, m: CommentRemove): boolean =>
  s.entity.t === "live" && s.entity.data.t === "issue" && m.existing.t === "none" && m.seq >= 1 && m.seq < s.entity.data.next_comment_seq;
const commentRemove = ({ state: s, live: l, data: d, message: m, env }: Readonly<{ state: State; live: Live; data: IssueData; message: CommentRemove; env: Env }>): Step =>
  match(m.existing, {
    some: (c) => {
      const live = bump({ live: l, data: { ...d, comment_count: d.comment_count - 1 }, op: m.op, now: env.now });
      return replying(drive({ ...s, entity: live }, [store(live), { t: "delete_comment", seq: c.seq }], env), {
        t: "removed",
      });
    },
    none: () => (removedBefore({ ...s, entity: l }, m) ? replying(drive(s, [], env), { t: "removed" }) : failing(s, "not_found", env)),
  });

// Requests to a live issue. Comments belong to issues only.
const onLive = ({ state: s, live: l, message: m, env }: Readonly<{ state: State; live: Live; message: Exclude<Msg, Create | Import | ShardReply>; env: Env }>): Step => {
  switch (m.t) {
    case "import_comments":
      return importComments({ state: s, live: l, message: m, env });
    case "import_finish":
      return importFinish({ state: { ...s, candidates: m.shards }, live: l, message: m, env });
    case "get":
      return showing({ state: s, live: l, wait: none, env });
    case "alarm":
      return replying(drive(s, [], env), { t: "none" });
    case "patch":
      return patchLive({ state: { ...s, candidates: m.shards }, live: l, message: m, env });
    case "comment_add":
      return l.data.t === "issue" ? commentAdd({ state: s, live: l, data: l.data, message: m, env }) : failing(s, "conflict", env);
    case "comment_remove":
      return l.data.t === "issue" ? commentRemove({ state: s, live: l, data: l.data, message: m, env }) : failing(s, "conflict", env);
    case "comment_edit":
      // Nothing listed changes: no revision bump. Setting the same body twice is naturally idempotent.
      return match(m.existing, {
        some: (c) => {
          const comment: Comment = { ...c, body: m.body, updated_at: c.body === m.body ? c.updated_at : env.now };
          return replying(drive(s, [{ t: "store_comment", comment }], env), { t: "comment", comment });
        },
        none: () => failing(s, "not_found", env),
      });
  }
};

export const step = (s: State, m: Msg, env: Env): Step => {
  switch (m.t) {
    case "shard_reply":
      return replying(onShardReply(s, m, env), { t: "none" });
    case "create":
      return create(s, m, env);
    case "import":
      return imported(s, m, env);
    case "import_comments":
    case "import_finish":
    case "get":
    case "alarm":
    case "patch":
    case "comment_add":
    case "comment_edit":
    case "comment_remove":
      return s.entity.t === "live"
        ? onLive({ state: s, live: s.entity, message: m, env })
        : { state: s, effects: [], reply: { t: "fail", outcome: "not_found" } };
  }
};

export const isHome = (l: Live, shard: string): boolean => is(l.sync.home, shard);
