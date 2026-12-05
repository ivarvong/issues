// The one place names are validated, folded and turned into Durable Object names.
// Rule 3: this function never changes its result for a name valid today. The allowed set may widen, never narrow.

import type { Option } from "./option.ts";
import { andThen, map, option, when } from "./option.ts";

declare const brand: unique symbol;
type Brand<B extends string> = string & { readonly [brand]: B };

export type Acc = Brand<"acc">;
export type Ns = Brand<"ns">;
export type Key = Brand<"key">;

const ALLOWED = /^[A-Za-z0-9._-]+$/;
export const MAX_NS = 64;
export const MAX_KEY = 128;
export const MAX_ACC = 64;

// Validate first, then fold. No Unicode normalization: look-alikes must not alias ASCII names.
const fold = <B extends string>(raw: string, max: number): Option<Brand<B>> =>
  when(
    raw.length >= 1 && raw.length <= max && ALLOWED.test(raw),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only place a brand is minted
    () => raw.toLowerCase() as Brand<B>,
  );

export const acc = (raw: string): Option<Acc> => fold<"acc">(raw, MAX_ACC);
export const ns = (raw: string): Option<Ns> => fold<"ns">(raw, MAX_NS);
export const key = (raw: string): Option<Key> => fold<"key">(raw, MAX_KEY);

// Durable Object names: pure functions of the token's account and the URL's names.
// EPOCH is part of every name. Pre-release, a change to stored shapes bumps it and starts an empty world
// instead of migrating; the old objects stay where they were, unreachable.
const EPOCH = "4";
export const issueName = (a: Acc, n: Ns, k: Key): string => `issue:${EPOCH}/${a}/${n}/${k}`;
export const nsName = (a: Acc, n: Ns): string => `ns:${EPOCH}/${a}/${n}`;
export const accountName = (a: Acc): string => `account:${EPOCH}/${a}`;
export const issuePool = (a: Acc, n: Ns): string => `idx:${EPOCH}/${a}/${n}`;
export const nsPool = (a: Acc): string => `idx:${EPOCH}/${a}`;
export const shardName = (pool: string, n: number): string => `${pool}#${n}`;

// `idx:{acc}/{ns}#{n}` -> pool and shard number. Names cannot contain '#', so the last '#' is the separator.
export type ShardRef = Readonly<{ pool: string; n: number }>;
export const parseShard = (name: string): Option<ShardRef> =>
  map(option(/^(.+)#(0|[1-9][0-9]*)$/.exec(name)), (m) => ({ pool: String(m[1]), n: Number(m[2]) }));

// `idx:{acc}` or `idx:{acc}/{ns}` -> the account that owns the pool.
export const poolAcc = (pool: string): Option<Acc> =>
  andThen(option(/^idx:[^/]+\/([^/]+)(\/.*)?$/.exec(pool)), (m) => acc(String(m[1])));

// Resource path used by token scopes: '' for the account, `{ns}`, or `{ns}/{key}`.
export type Resource = Readonly<{ t: "account" }> | Readonly<{ t: "ns"; ns: Ns }> | Readonly<{ t: "issue"; ns: Ns; key: Key }>;
export const resourcePath = (r: Resource): string => {
  switch (r.t) {
    case "account":
      return "";
    case "ns":
      return r.ns;
    case "issue":
      return `${r.ns}/${r.key}`;
  }
};
