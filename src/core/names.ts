// The one place names are validated, folded and turned into Durable Object names.
// Rule 3: this function never changes its result for a name valid today. The allowed set may widen, never narrow.

import type { Option } from "./option.ts";
import { andThen, map, option, when } from "./option.ts";

declare const brand: unique symbol;
type Brand<B extends string> = string & { readonly [brand]: B };

export type Account = Brand<"account">;
export type Namespace = Brand<"namespace">;
export type Key = Brand<"key">;

const ALLOWED = /^[A-Za-z0-9._-]+$/;
export const MAX_NAMESPACE = 64;
export const MAX_KEY = 128;
export const MAX_ACCOUNT = 64;

// Validate first, then fold. No Unicode normalization: look-alikes must not alias ASCII names.
const fold = <B extends string>(raw: string, max: number): Option<Brand<B>> =>
  when(
    raw.length >= 1 && raw.length <= max && ALLOWED.test(raw),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only place a brand is minted
    () => raw.toLowerCase() as Brand<B>,
  );

export const account = (raw: string): Option<Account> => fold<"account">(raw, MAX_ACCOUNT);
// `.` and `..` are path steps to every URL parser, so a request for one never arrives under that name and
// nothing was ever stored under it: refusing them here (paths and token scopes alike) narrows nothing in use.
const addressable = (raw: string): boolean => raw !== "." && raw !== "..";
export const namespace = (raw: string): Option<Namespace> => andThen(when(addressable(raw), () => raw), (name) => fold<"namespace">(name, MAX_NAMESPACE));
export const key = (raw: string): Option<Key> => andThen(when(addressable(raw), () => raw), (name) => fold<"key">(name, MAX_KEY));

// Durable Object names: pure functions of the token's account and the URL's names.
// EPOCH is part of every name, and it is FROZEN at 9: a customer's issues live under these names, and another
// value is an empty world with every one of them out of reach. Until 2026-12-06 a change to stored shapes
// bumped it; since then stored shapes change in place (src/do/migrations.ts, docs/migrations.md), and
// bin/schema.ts (run by bin/ship.sh) refuses a deploy in which this line says anything else.
const EPOCH = "9";
export const issueName = (a: Account, n: Namespace, k: Key): string => `issue:${EPOCH}/${a}/${n}/${k}`;
export const namespaceName = (a: Account, n: Namespace): string => `namespace:${EPOCH}/${a}/${n}`;
export const accountName = (a: Account): string => `account:${EPOCH}/${a}`;
export const issuePool = (a: Account, n: Namespace): string => `idx:${EPOCH}/${a}/${n}`;
export const namespacePool = (a: Account): string => `idx:${EPOCH}/${a}`;
export const shardName = (pool: string, n: number): string => `${pool}#${n}`;
// From an object's name back to what it names: a shard's row is filed under its entity's object name, so a
// walk over a shard (the export) reads names here. none: not a namespace of this account, or not an issue of
// this account and namespace.
export const namespaceIn = ({ account: a, name }: Readonly<{ account: Account; name: string }>): Option<Namespace> => {
  const prefix = `namespace:${EPOCH}/${a}/`;
  return andThen(when(name.startsWith(prefix), () => name.slice(prefix.length)), namespace);
};
export const keyIn = ({ account: a, namespace: n, name }: Readonly<{ account: Account; namespace: Namespace; name: string }>): Option<Key> => {
  const prefix = `issue:${EPOCH}/${a}/${n}/`;
  return andThen(when(name.startsWith(prefix), () => name.slice(prefix.length)), key);
};

// `idx:{account}/{namespace}#{n}` -> pool and shard number. Names cannot contain '#', so the last '#' is the separator.
export type ShardRef = Readonly<{ pool: string; n: number }>;
export const parseShard = (name: string): Option<ShardRef> =>
  map(option(/^(.+)#(0|[1-9][0-9]*)$/.exec(name)), (m) => ({ pool: String(m[1]), n: Number(m[2]) }));

// `idx:{account}` or `idx:{account}/{namespace}` -> the account that owns the pool.
export const poolAccount = (pool: string): Option<Account> =>
  andThen(option(/^idx:[^/]+\/([^/]+)(\/.*)?$/.exec(pool)), (m) => account(String(m[1])));

// The namespace a pool indexes: some for a namespace's issue pool, none for the account's pool of namespaces.
export const poolNamespace = (pool: string): Option<string> =>
  andThen(option(/^idx:[^/]+\/[^/]+\/(.+)$/.exec(pool)), (m) => map(option(m[1]), String));

// Resource path used by token scopes: '' for the account, `{namespace}`, or `{namespace}/{key}`.
export type Resource = Readonly<{ t: "account" }> | Readonly<{ t: "namespace"; namespace: Namespace }> | Readonly<{ t: "issue"; namespace: Namespace; key: Key }>;
export const resourcePath = (r: Resource): string => {
  switch (r.t) {
    case "account":
      return "";
    case "namespace":
      return r.namespace;
    case "issue":
      return `${r.namespace}/${r.key}`;
  }
};
