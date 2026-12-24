// The one place names and IDs are validated, folded and turned into Durable Object names.
//
// Two kinds of thing are told apart here, and nowhere mixed:
//   an ID     minted once by the service, permanent, and the only thing an object's name is built from
//   a name    chosen by a person or a program. An account's name is a label. A namespace's name is the address
//             its NamespaceDO is claimed under, and what it leads to is the namespace's ID. An issue's key is
//             the exception: the caller picked it as the issue's identity, so it is permanent too
// So everything under a namespace hangs off its ID, and nothing but the NamespaceDO knows what it is called.
//
// Rule 3: no function here ever changes its result for an input valid today. The allowed set may widen, never
// narrow. bin/schema.ts holds the object names to that: schema.lock records what they are.

import type { Option } from "./option.ts";
import { andThen, getOr, map, option, when } from "./option.ts";

declare const brand: unique symbol;
type Brand<B extends string> = string & { readonly [brand]: B };

export type AccountId = Brand<"account_id">;
export type NamespaceId = Brand<"namespace_id">;
export type Namespace = Brand<"namespace">;
export type Key = Brand<"key">;

const ALLOWED = /^[A-Za-z0-9._-]+$/;
export const MAX_NAMESPACE = 64;
export const MAX_KEY = 128;
export const MAX_ACCOUNT = 64; // of an account's ID, and of its name

// ---- IDs ---------------------------------------------------------------------------------------------------
// 128 random bits in base32 (RFC 4648, lower case, no padding): 26 characters, all of them allowed in a name.
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export const ID_BYTES = 16;
const base32 = (bytes: Uint8Array): string => {
  const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("");
  return Array.from({ length: Math.ceil(bits.length / 5) }, (_, at) => BASE32.charAt(Number.parseInt(bits.slice(at * 5, at * 5 + 5).padEnd(5, "0"), 2))).join("");
};

// An account's ID is `acct_` and 26 characters, or a reserved one, `internal-…`: the service's own tooling
// (canary, smoke, drills). A reserved ID exists by being written here and is never a customer's, so whether an
// account is a customer is read off its ID, wherever the ID is, with nothing to look up.
export const INTERNAL = "internal-";
const ACCOUNT_ID = /^(acct_[a-z2-7]{26}|internal-[a-z0-9][a-z0-9._-]{0,54})$/;
const NAMESPACE_ID = /^ns_[a-z2-7]{26}$/;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an account ID's brand is minted here only
export const accountId = (raw: string): Option<AccountId> => when(ACCOUNT_ID.test(raw), () => raw as AccountId);
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a namespace ID's brand is minted here only
export const namespaceId = (raw: string): Option<NamespaceId> => when(NAMESPACE_ID.test(raw), () => raw as NamespaceId);
export const accountIdFrom = (bytes: Uint8Array): Option<AccountId> => accountId(`acct_${base32(bytes)}`);
export const namespaceIdFrom = (bytes: Uint8Array): Option<NamespaceId> => namespaceId(`ns_${base32(bytes)}`);
export const internal = (account_id: string): boolean => account_id.startsWith(INTERNAL);

// ---- names -------------------------------------------------------------------------------------------------
// Validate first, then fold. No Unicode normalization: look-alikes must not alias ASCII names.
const fold = <B extends string>(raw: string, max: number): Option<Brand<B>> =>
  when(
    raw.length >= 1 && raw.length <= max && ALLOWED.test(raw),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only place a name's brand is minted
    () => raw.toLowerCase() as Brand<B>,
  );
// `.` and `..` are path steps to every URL parser, so a request for one never arrives under that name and
// nothing was ever stored under it: refusing them here (paths and token scopes alike) narrows nothing in use.
const addressable = (raw: string): boolean => raw !== "." && raw !== "..";
export const namespace = (raw: string): Option<Namespace> => andThen(when(addressable(raw), () => raw), (name) => fold<"namespace">(name, MAX_NAMESPACE));
export const key = (raw: string): Option<Key> => andThen(when(addressable(raw), () => raw), (name) => fold<"key">(name, MAX_KEY));
// An account's name: a label for people and logs, in the casing given. It addresses nothing and need not be unique.
export const accountLabel = (raw: string): Option<string> => when(raw.length >= 1 && raw.length <= MAX_ACCOUNT && ALLOWED.test(raw), () => raw);

// ---- Durable Object names ----------------------------------------------------------------------------------
//   AccountDO     {account_id}
//   NamespaceDO   {account_id}/{namespace}
//   IssueDO       {namespace_id}/{key}
//   IndexShard    {pool}/{n}      the pool of a namespace's issues is {namespace_id}, of an account's namespaces {account_id}
//   PoolDO        {pool}
// Each class has its own set of names, so a name does not say its class. Neither an ID nor a name can hold a
// `/`, and no account ID is a namespace ID, so no two things of one class share a name.
export const accountName = (account_id: AccountId): string => account_id;
export const namespaceName = (account_id: AccountId, n: Namespace): string => `${account_id}/${n}`;
export const issueName = (namespace_id: NamespaceId, k: Key): string => `${namespace_id}/${k}`;
export const issuePool = (namespace_id: NamespaceId): string => namespace_id;
export const namespacePool = (account_id: AccountId): string => account_id;
export const shardName = (pool: string, n: number): string => `${pool}/${n}`;

// `{pool}/{n}` -> pool and shard number.
export type ShardRef = Readonly<{ pool: string; n: number }>;
export const parseShard = (name: string): Option<ShardRef> =>
  map(option(/^([^/]+)\/(0|[1-9][0-9]*)$/.exec(name)), (m) => ({ pool: String(m[1]), n: Number(m[2]) }));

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

// ---- the names, by example ---------------------------------------------------------------------------------
// What each function above answers for one fixed account, namespace and issue. bin/schema.ts records these in
// schema.lock and refuses a deploy that changes one (Rule 3). A new kind of object adds a line.
const EXAMPLE = { account_id: accountIdFrom(new Uint8Array(ID_BYTES)), namespace_id: namespaceIdFrom(new Uint8Array(ID_BYTES).fill(255)), namespace: namespace("Docs"), key: key("Fix-Login") };
const said = (name: Option<string>): string => getOr(name, "(refused)");
export const EXAMPLES: Readonly<Record<string, string>> = {
  "an account's ID, of 16 zero bytes": said(EXAMPLE.account_id),
  "a namespace's ID, of 16 bytes 255": said(EXAMPLE.namespace_id),
  AccountDO: said(map(EXAMPLE.account_id, accountName)),
  NamespaceDO: said(andThen(EXAMPLE.account_id, (id) => map(EXAMPLE.namespace, (n) => namespaceName(id, n)))),
  IssueDO: said(andThen(EXAMPLE.namespace_id, (id) => map(EXAMPLE.key, (k) => issueName(id, k)))),
  "IndexShard of a namespace's issues": said(map(EXAMPLE.namespace_id, (id) => shardName(issuePool(id), 0))),
  "IndexShard of an account's namespaces": said(map(EXAMPLE.account_id, (id) => shardName(namespacePool(id), 0))),
};
