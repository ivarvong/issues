// The account export as an explicit walk (README "Export", docs/export.md). An export is everything an account
// owns, in one fixed order, cut into pages; the cursor a page ends with IS the position of the walk, so any
// server can go on from it and nothing is held between pages.
//
//   namespaces  --a namespace's row-->                     issues     (its namespace item is given first)
//   namespaces  --the shard has no more rows-->            namespaces (the next shard of the account's pool)
//   namespaces  --the pool has no more shards-->           done
//   issues      --an issue with comments that are not all
//                 on this page-->                          comments
//   issues      --the shard has no more rows-->            issues     (the next shard of the namespace's pool)
//   issues      --the pool has no more shards-->           namespaces (after this namespace's row)
//   comments    --the issue has no more comments-->        issues     (after this issue's row)
//
// The order: the account's namespaces, shard by shard of its pool and by creation time within a shard; under
// each namespace its issues, the same way; under each issue its comments, by sequence number. An issue's item
// comes before its comments, and a namespace's before its issues.
//
// A position names things by their own names (a namespace, an issue key), never by an object's name: whoever
// goes on from a cursor reaches only objects of the account its token is for.
import type { Decoder } from "./decode.ts";
import { b64url, int, json, object, optionOf, str, unb64url, variant } from "./decode.ts";
import type { Key, Namespace } from "./names.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, map, none, some, when } from "./option.ts";

// A row of a shard, as a place to go on after: when its entity was created, and the entity's name.
export type SpaceMark = Readonly<{ at: number; namespace: Namespace }>;
// `key`: the issue's key as displayed (casing as given at create), which folds to the key it is addressed by.
export type IssueMark = Readonly<{ at: number; key: string }>;
// The namespace being exported: its row's place in the account's pool, so the walk can go on after it.
export type Space = Readonly<{ shard: number; at: number; namespace: Namespace }>;

export type Walk =
  | Readonly<{ t: "namespaces"; shard: number; after: Option<SpaceMark> }>
  | Readonly<{ t: "issues"; space: Space; shard: number; after: Option<IssueMark> }>
  | Readonly<{ t: "comments"; space: Space; shard: number; issue: IssueMark; after: number }>
  | Readonly<{ t: "done" }>;

export const START: Walk = { t: "namespaces", shard: 0, after: none };

// ---- the transitions ---------------------------------------------------------------------------------------
export const intoNamespace = ({ shard, mark }: Readonly<{ shard: number; mark: SpaceMark }>): Walk => ({ t: "issues", space: { shard, at: mark.at, namespace: mark.namespace }, shard: 0, after: none });
export const pastNamespace = (space: Space): Walk => ({ t: "namespaces", shard: space.shard, after: some({ at: space.at, namespace: space.namespace }) });
export const intoComments = ({ walk, issue, after }: Readonly<{ walk: Extract<Walk, { t: "issues" }>; issue: IssueMark; after: number }>): Extract<Walk, { t: "comments" }> => ({ t: "comments", space: walk.space, shard: walk.shard, issue, after });
export const pastIssue = ({ space, shard, issue }: Readonly<{ space: Space; shard: number; issue: IssueMark }>): Walk => ({ t: "issues", space, shard, after: some(issue) });
// The next shard of the pool being walked. Whether there is one is for whoever reads the pool to say.
export const nextShard = (walk: Extract<Walk, { t: "namespaces" | "issues" }>): Walk => (walk.t === "namespaces" ? { t: "namespaces", shard: walk.shard + 1, after: none } : { t: "issues", space: walk.space, shard: walk.shard + 1, after: none });

// ---- the page's bounds -------------------------------------------------------------------------------------
// A page ends before the item that would pass its count or its bytes, and always holds one item when there is
// one to give: a single item larger than the byte bound is a page of its own.
export type Held = Readonly<{ items: number; bytes: number }>;
export type Bounds = Readonly<{ items: number; bytes: number }>;
export const fits = ({ held, bytes, bounds }: Readonly<{ held: Held; bytes: number; bounds: Bounds }>): boolean => held.items === 0 || (held.items < bounds.items && held.bytes + bytes <= bounds.bytes);
export const full = ({ held, bounds }: Readonly<{ held: Held; bounds: Bounds }>): boolean => held.items >= bounds.items || held.bytes >= bounds.bytes;

// ---- the cursor --------------------------------------------------------------------------------------------
// The walk as JSON with named fields, in base64url. It is read back strictly: a name in it must be a name as
// the service folds it, and a number a whole number that is not negative.
const count: Decoder<number> = (u) => andThen(int(u), (n) => when(n >= 0, () => n));
const namespaceOf: Decoder<Namespace> = (u) => andThen(andThen(str(u), names.namespace), (folded) => when(folded === u, () => folded));
const keyOf: Decoder<string> = (u) => andThen(str(u), (shown) => map(names.key(shown), () => shown));
const spaceOf: Decoder<Space> = object({ shard: count, at: count, namespace: namespaceOf });
const spaceMarkOf: Decoder<SpaceMark> = object({ at: count, namespace: namespaceOf });
const issueMarkOf: Decoder<IssueMark> = object({ at: count, key: keyOf });
const walkOf = variant<Walk>({
  namespaces: { shard: count, after: optionOf(spaceMarkOf) },
  issues: { space: spaceOf, shard: count, after: optionOf(issueMarkOf) },
  comments: { space: spaceOf, shard: count, issue: issueMarkOf, after: count },
  done: {},
});
export const encodeWalk = (walk: Walk): string => b64url(JSON.stringify(walk));
export const decodeWalk = (cursor: string): Option<Walk> => andThen(andThen(unb64url(cursor), json), walkOf);

// The issue a mark names, as it is addressed.
export const keyAt = (mark: IssueMark): Option<Key> => names.key(mark.key);
