// Stateless signed bearer tokens: parse, check, authorize, mint. The MAC itself is computed by the shell
// (it needs WebCrypto); everything decided about a token is decided here.
//
//   iss_v3.{kid}.{claims}.{mac}    mac = HMAC-SHA256 over "iss_v3.{kid}.{claims}"

import { array, b64url, int, json, maybe, object, oneOf, str, unb64url } from "./decode.ts";
import type { Decoder } from "./decode.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, getOr, isSome, map, none, some } from "./option.ts";
import type { Result } from "./types.ts";
import { err, ok } from "./types.ts";

export const ACTIONS = ["read", "write", "admin", "mint"] as const;
export type Action = (typeof ACTIONS)[number];

// Where an account's Durable Objects live. Fixed when an operator mints for the account and inherited by
// every token minted from that one. "" means not set.
//   jur: a jurisdiction. Every object of the account is created in it and never leaves it. The same account
//        name in another jurisdiction is a different, separate account.
//   loc: a location hint, used when an object is first created. Best effort.
export const JURISDICTIONS = ["eu", "us", "fedramp"] as const;
export const LOCATIONS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number] | "";
export type Location = (typeof LOCATIONS)[number] | "";
export type Place = Readonly<{ jur: Jurisdiction; loc: Location }>;
export const ANYWHERE: Place = { jur: "", loc: "" };
// A place as stored or sent: each part is a known value or "".
export const jurisdictionOf: Decoder<Jurisdiction> = oneOf(["", ...JURISDICTIONS]);
export const locationOf: Decoder<Location> = oneOf(["", ...LOCATIONS]);

export type Claims = Readonly<{
  tid: string; // token id, a v4 UUID
  anc: readonly string[]; // the ids of the tokens it descends from, oldest first: revoking any of them revokes it
  account: string;
  jur: Jurisdiction;
  loc: Location;
  scope: string; // "*", "{namespace}" or "{namespace}/{key}", normalized
  act: readonly Action[];
  iat: number; // seconds
  exp: number; // seconds, at most 90 days after iat
}>;

export const MAX_TTL_S = 90 * 24 * 60 * 60;
export const MAX_DEPTH = 8; // how many generations a token can be minted from another
export const PREFIX = "iss_v3";

const validScope = (scope: string): boolean => {
  const parts = scope.split("/");
  const [n, k] = [parts.slice(0, 1).join(""), parts.slice(1).join("/")];
  return (
    scope === "*" ||
    (parts.length === 1 && isSome(names.namespace(n)) && n === n.toLowerCase()) ||
    (parts.length === 2 && isSome(names.namespace(n)) && isSome(names.key(k)) && scope === scope.toLowerCase())
  );
};

// A token minted before places existed has neither field: it is placed nowhere in particular.
const orUnset = <T extends string>(d: Decoder<T>): Decoder<T | ""> => (u) => (u === "" ? some("") : map(maybe(d)(u), (o) => getOr<T | "">(o, "")));
const claimsShape: Decoder<Claims> = object({
  tid: str,
  anc: array(str),
  account: str,
  jur: orUnset(oneOf(JURISDICTIONS)),
  loc: orUnset(oneOf(LOCATIONS)),
  scope: str,
  act: array(oneOf(ACTIONS)),
  iat: int,
  exp: int,
});

export const decodeClaims = (u: unknown): Option<Claims> =>
  andThen(claimsShape(u), (c) =>
    isSome(names.account(c.account)) && c.account === c.account.toLowerCase() && validScope(c.scope) && c.anc.length <= MAX_DEPTH && c.exp > c.iat && c.exp - c.iat <= MAX_TTL_S
      ? some(c)
      : none,
  );

export type Parsed = Readonly<{ kid: string; signing_input: string; mac: string; claims: Claims }>;

export const parse = (token: string): Option<Parsed> => {
  const parts = token.split(".");
  const [prefix, kid, body, mac] = [0, 1, 2, 3].map((i) => parts.slice(i, i + 1).join(""));
  return parts.length === 4 && prefix === PREFIX && /^[A-Za-z0-9_]{1,32}$/.test(String(kid))
    ? map(andThen(andThen(unb64url(String(body)), json), decodeClaims), (claims) => ({
        kid: String(kid),
        signing_input: `${PREFIX}.${String(kid)}.${String(body)}`,
        mac: String(mac),
        claims,
      }))
    : none;
};

export const signingInput = (kid: string, claims: Claims): string => `${PREFIX}.${kid}.${b64url(JSON.stringify(claims))}`;

// ---- validity ------------------------------------------------------------------------------------

export type Revocations = Readonly<{ revoked_before: number; revoked: readonly string[] }>;
export const noRevocations: Revocations = { revoked_before: 0, revoked: [] };

export type Validity = "valid" | "expired" | "revoked";
export const validity = (c: Claims, now_s: number, r: Revocations): Validity =>
  c.exp <= now_s ? "expired" : [c.tid, ...c.anc].some((t) => r.revoked.includes(t)) || c.iat < r.revoked_before ? "revoked" : "valid";

// ---- authorization -------------------------------------------------------------------------------

// `inner` is equal to or inside `outer`. The account level (path "") is inside "*" only.
export const within = (inner: string, outer: string): boolean =>
  outer === "*" || (inner !== "" && (inner === outer || inner.startsWith(`${outer}/`)));

export const allows = (c: Claims, action: Action, path: string): boolean => c.act.includes(action) && within(path, c.scope);

// ---- minting -------------------------------------------------------------------------------------

// A magic token is one of a fixed list of admin tokens: it may mint any token for any account.
export type Minter = Readonly<{ t: "magic" }> | Readonly<{ t: "token"; claims: Claims }>;
// `jurisdiction` and `location_hint`: only an operator sets them. A token may repeat its own; it cannot change them.
export type MintRequest = Readonly<{
  account: Option<string>;
  scope: string;
  act: readonly Action[];
  ttl_seconds: number;
  jurisdiction: Option<Jurisdiction>;
  location_hint: Option<Location>;
}>;
export type MintError = "invalid" | "forbidden";
export type MintEnv = Readonly<{ now_s: number; tid: string }>;

const drafted = (account: string, place: Place, anc: readonly string[], r: MintRequest, env: MintEnv): Result<Claims, MintError> => {
  const claims: Claims = { tid: env.tid, anc, account, jur: place.jur, loc: place.loc, scope: r.scope, act: r.act, iat: env.now_s, exp: env.now_s + r.ttl_seconds };
  return isSome(decodeClaims(claims)) && r.act.length > 0 ? ok(claims) : err("invalid");
};

export const mint = (minter: Minter, r: MintRequest, env: MintEnv): Result<Claims, MintError> => {
  switch (minter.t) {
    case "magic":
      return r.account.t === "some" ? drafted(r.account.value, { jur: getOr(r.jurisdiction, ""), loc: getOr(r.location_hint, "") }, [], r, env) : err("invalid");
    case "token": {
      const m = minter.claims;
      const draft = drafted(m.account, { jur: m.jur, loc: m.loc }, [...m.anc, m.tid], r, env);
      const allowed =
        m.act.includes("mint") &&
        (r.account.t === "none" || r.account.value === m.account) &&
        getOr(r.jurisdiction, m.jur) === m.jur &&
        getOr(r.location_hint, m.loc) === m.loc &&
        within(r.scope === "*" ? "" : r.scope, m.scope) &&
        r.act.every((a) => m.act.includes(a)) &&
        env.now_s + r.ttl_seconds <= m.exp;
      return draft.t === "err" ? draft : allowed ? draft : err("forbidden");
    }
  }
};
