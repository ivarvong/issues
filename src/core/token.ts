// Stateless signed bearer tokens: parse, check, authorize, mint. The MAC itself is computed by the shell
// (it needs WebCrypto); everything decided about a token is decided here.
//
//   iss_v6.{kid}.{claims}.{mac}    mac = HMAC-SHA256 over "iss_v6.{kid}.{claims}"
//
// Every token belongs to a family: a root (minted by an operator's magic token) and everything minted from
// it, at any depth. Each token carries its root's issue time, unchanged from the root. A revocation by time
// is judged on that root time, never on the token's own: a token minted from a revoked one, whenever and
// through whatever stale copy of the revocation record, is as revoked as the token that minted it.

import { array, b64url, int, json, maybe, object, oneOf, str, unb64url } from "./decode.ts";
import type { Decoder } from "./decode.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, getOr, head, isSome, map, none, some } from "./option.ts";
import type { Result } from "./types.ts";
import { err, ok } from "./types.ts";

export const ACTIONS = ["read", "write", "admin", "mint"] as const;
export type Action = (typeof ACTIONS)[number];

// Where an account's Durable Objects live. Fixed when an operator mints for the account and inherited by
// every token minted from that one. "" means not set.
//   jurisdiction: a jurisdiction. Every object of the account is created in it and never leaves it. An account
//        exists in the one it was created in: a mint that names another finds no such account.
//   location_hint: a location hint, used when an object is first created. Best effort.
export const JURISDICTIONS = ["eu", "us", "fedramp"] as const;
export const LOCATIONS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"] as const;
export type Jurisdiction = (typeof JURISDICTIONS)[number] | "";
export type Location = (typeof LOCATIONS)[number] | "";
export type Place = Readonly<{ jurisdiction: Jurisdiction; location_hint: Location }>;
export const ANYWHERE: Place = { jurisdiction: "", location_hint: "" };
// A place as stored or sent: each part is a known value or "".
export const jurisdictionOf: Decoder<Jurisdiction> = oneOf(["", ...JURISDICTIONS]);
export const locationOf: Decoder<Location> = oneOf(["", ...LOCATIONS]);

export type Claims = Readonly<{
  token_id: string; // token id, a v4 UUID
  ancestors: readonly string[]; // the ids of the tokens it descends from, oldest first: revoking any of them revokes it
  account_id: string; // permanent (core/names.ts). What the account is called is not in the token: it can change
  jurisdiction: Jurisdiction;
  location_hint: Location;
  scope: string; // "*", "{namespace}" or "{namespace}/{key}", normalized
  actions: readonly Action[];
  issued_at: number; // ms
  root_issued_at: number; // ms. The issue time of the operator-minted token it descends from; a root's is its own issued_at
  expires_at: number; // ms, on a whole second, at most 90 days after issued_at
}>;

export const MAX_TTL_S = 90 * 24 * 60 * 60;
export const MAX_DEPTH = 8; // how many generations a token can be minted from another
export const PREFIX = "iss_v6";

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
  token_id: str,
  ancestors: array(str),
  account_id: str,
  jurisdiction: orUnset(oneOf(JURISDICTIONS)),
  location_hint: orUnset(oneOf(LOCATIONS)),
  scope: str,
  actions: array(oneOf(ACTIONS)),
  issued_at: int,
  root_issued_at: int,
  expires_at: int,
});

// A root's root time is its own issue time; nothing is issued before its root.
const rootTimeOk = (c: Claims): boolean => (c.ancestors.length === 0 ? c.root_issued_at === c.issued_at : c.root_issued_at <= c.issued_at);

export const decodeClaims = (u: unknown): Option<Claims> =>
  andThen(claimsShape(u), (c) =>
    isSome(names.accountId(c.account_id)) && validScope(c.scope) && c.ancestors.length <= MAX_DEPTH && rootTimeOk(c) && c.expires_at > c.issued_at && c.expires_at - c.issued_at <= MAX_TTL_S * 1000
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

// revoked_before: ms. Every token whose root was issued strictly before it is revoked.
// revoked: token ids. Each revokes that token and every token minted from it, at any depth.
export type Revocations = Readonly<{ revoked_before: number; revoked: readonly string[] }>;
export const noRevocations: Revocations = { revoked_before: 0, revoked: [] };

export type Validity = "valid" | "expired" | "revoked";
// `now` in ms. The comparison with revoked_before is strict, so "mint a replacement root, then revoke before
// the replacement's issued_at" keeps the replacement and its family, and ends every family rooted earlier.
// Root issue times are not unique: two roots issued in the same millisecond are kept or ended together by any
// revoked_before, and only a token id separates them.
export const validity = (c: Claims, now: number, r: Revocations): Validity =>
  c.expires_at <= now ? "expired" : [c.token_id, ...c.ancestors].some((t) => r.revoked.includes(t)) || c.root_issued_at < r.revoked_before ? "revoked" : "valid";

// ---- authorization -------------------------------------------------------------------------------

// `inner` is equal to or inside `outer`. The account level (path "") is inside "*" only.
export const within = (inner: string, outer: string): boolean =>
  outer === "*" || (inner !== "" && (inner === outer || inner.startsWith(`${outer}/`)));

export const allows = (c: Claims, action: Action, path: string): boolean => c.actions.includes(action) && within(path, c.scope);

// ---- minting -------------------------------------------------------------------------------------

// A magic token is one of a fixed list of admin tokens: it may mint any token for any account.
export type Minter = Readonly<{ t: "magic" }> | Readonly<{ t: "token"; claims: Claims }>;
// `jurisdiction` and `location_hint`: only an operator sets them. A token may repeat its own; it cannot change them.
export type MintRequest = Readonly<{
  account_id: Option<string>;
  scope: string;
  actions: readonly Action[];
  ttl_seconds: number;
  jurisdiction: Option<Jurisdiction>;
  location_hint: Option<Location>;
}>;
// invalid_account, invalid_scope: malformed. too_deep: one generation too many. forbidden: more than the minter holds.
export type MintError = "invalid_account" | "invalid_scope" | "too_deep" | "forbidden";
export type MintEnv = Readonly<{ now: number; token_id: string }>; // now: ms

// Expiry falls on a whole second: the second of issue plus the lifetime. A token minted in the same second as
// its parent, with the same lifetime, expires with it and not a few milliseconds after, which would be refused.
const expiryOf = (now: number, ttl_seconds: number): number => (Math.floor(now / 1000) + ttl_seconds) * 1000;

// A child never expires after its minter, but both expiries are rounded down to a whole second, each from its
// own issue time: a child asking for its minter's own lifetime a moment later, or for what the minter had left
// as computed a moment ago, overshoots it by a second whenever the clock has crossed one in between. So the
// overshoot is measured before rounding, to the millisecond: the child's issue time plus `ttl_seconds` against
// the minter's issue time plus its own lifetime. Under one second it comes from rounding alone, and the child
// is given its minter's expiry; one second or more is asking for more than the minter holds.
const overshootOf = ({ minter, now, ttl_seconds }: Readonly<{ minter: Claims; now: number; ttl_seconds: number }>): number =>
  now + ttl_seconds * 1000 - (minter.issued_at + minter.expires_at - Math.floor(minter.issued_at / 1000) * 1000);

// `root_issued_at`: none for a root (its own issue time), the minter's for a token minted from another.
type Draft = Readonly<{ account_id: string; place: Place; ancestors: readonly string[]; root_issued_at: Option<number>; request: MintRequest; env: MintEnv }>;
const drafted = ({ account_id, place, ancestors, root_issued_at, request: r, env }: Draft): Result<Claims, MintError> => {
  const claims: Claims = { token_id: env.token_id, ancestors, account_id, jurisdiction: place.jurisdiction, location_hint: place.location_hint, scope: r.scope, actions: r.actions, issued_at: env.now, root_issued_at: getOr(root_issued_at, env.now), expires_at: expiryOf(env.now, r.ttl_seconds) };
  return !isSome(names.accountId(account_id))
    ? err("invalid_account")
    : ancestors.length > MAX_DEPTH
      ? err("too_deep")
      : isSome(decodeClaims(claims)) && r.actions.length > 0
        ? ok(claims)
        : err("invalid_scope");
};

export const mint = (minter: Minter, r: MintRequest, env: MintEnv): Result<Claims, MintError> => {
  switch (minter.t) {
    case "magic":
      return r.account_id.t === "some" ? drafted({ account_id: r.account_id.value, place: { jurisdiction: getOr(r.jurisdiction, ""), location_hint: getOr(r.location_hint, "") }, ancestors: [], root_issued_at: none, request: r, env }) : err("invalid_account");
    case "token": {
      const m = minter.claims;
      const draft = drafted({ account_id: m.account_id, place: { jurisdiction: m.jurisdiction, location_hint: m.location_hint }, ancestors: [...m.ancestors, m.token_id], root_issued_at: some(m.root_issued_at), request: r, env });
      const allowed =
        m.actions.includes("mint") &&
        (r.account_id.t === "none" || r.account_id.value === m.account_id) &&
        getOr(r.jurisdiction, m.jurisdiction) === m.jurisdiction &&
        getOr(r.location_hint, m.location_hint) === m.location_hint &&
        within(r.scope === "*" ? "" : r.scope, m.scope) &&
        r.actions.every((a) => m.actions.includes(a)) &&
        (expiryOf(env.now, r.ttl_seconds) <= m.expires_at || overshootOf({ minter: m, now: env.now, ttl_seconds: r.ttl_seconds }) < 1000);
      return draft.t === "err" ? draft : allowed ? ok({ ...draft.value, expires_at: Math.min(draft.value.expires_at, m.expires_at) }) : err("forbidden");
    }
  }
};

// ---- the account's record of its mints -------------------------------------------------------------
// Every mint is recorded in the account's object before the token is handed out (entry/gateway.ts
// `mintToken`), so an account's admin can list its tokens. The record is everything about the token except
// the token: no MAC and no hash of it, so a leaked record lets no one in.
export type Minted = Readonly<{
  token_id: string;
  ancestors: readonly string[]; // oldest first: the last one is the token that minted it
  root_issued_at: number; // ms
  scope: string;
  actions: readonly Action[];
  issued_at: number; // ms
  expires_at: number; // ms
}>;
export const mintedOf = (c: Claims): Minted => ({ token_id: c.token_id, ancestors: c.ancestors, root_issued_at: c.root_issued_at, scope: c.scope, actions: c.actions, issued_at: c.issued_at, expires_at: c.expires_at });

// Where a page of the list ends: the list is in mint order (issue time, then token id).
export type TokenCursor = Readonly<{ issued_at: number; token_id: string }>;
export const encodeTokenCursor = (c: TokenCursor): string => b64url(JSON.stringify({ issued_at: c.issued_at, token_id: c.token_id }));
export const decodeTokenCursor = (s: string): Option<TokenCursor> => andThen(andThen(unb64url(s), json), object({ issued_at: int, token_id: str }));

// A single-token revocation as the record holds it, with when it was made (ms).
export type Revoked = Readonly<{ token_id: string; at: number }>;
// Why a listed token is revoked: one of its own family's ids was revoked (itself or an ancestor), or its
// root was issued before the account's mark. Judged exactly as `validity` judges a token that is presented.
export type Revocation = Readonly<{ by: "token"; token_id: string; at: number }> | Readonly<{ by: "before"; before: number }>;
export const revocationOf = ({ minted, revoked_before, revoked }: Readonly<{ minted: Minted; revoked_before: number; revoked: readonly Revoked[] }>): Option<Revocation> => {
  // Itself first, then its ancestors from the nearest: the revocation closest to the token is the one named.
  const family = [minted.token_id, ...minted.ancestors.toReversed()];
  const named = head(family.flatMap((id) => revoked.filter((r) => r.token_id === id)));
  return named.t === "some"
    ? some<Revocation>({ by: "token", token_id: named.value.token_id, at: named.value.at })
    : minted.root_issued_at < revoked_before
      ? some<Revocation>({ by: "before", before: revoked_before })
      : none;
};
