// Stateless signed bearer tokens: parse, check, authorize, mint. The MAC itself is computed by the shell
// (it needs WebCrypto); everything decided about a token is decided here.
//
//   iss_v2.{kid}.{claims}.{mac}    mac = HMAC-SHA256 over "iss_v2.{kid}.{claims}"

import { array, b64url, int, json, object, oneOf, str, unb64url } from "./decode.ts";
import type { Decoder } from "./decode.ts";
import * as names from "./names.ts";
import type { Option } from "./option.ts";
import { andThen, isSome, map, none, some } from "./option.ts";
import type { Result } from "./types.ts";
import { err, ok } from "./types.ts";

export const ACTIONS = ["read", "write", "admin", "mint"] as const;
export type Action = (typeof ACTIONS)[number];

export type Claims = Readonly<{
  tid: string; // token id, a v4 UUID
  anc: readonly string[]; // the ids of the tokens it descends from, oldest first: revoking any of them revokes it
  acc: string;
  scope: string; // "*", "{ns}" or "{ns}/{key}", normalized
  act: readonly Action[];
  iat: number; // seconds
  exp: number; // seconds, at most 90 days after iat
}>;

export const MAX_TTL_S = 90 * 24 * 60 * 60;
export const MAX_DEPTH = 8; // how many generations a token can be minted from another
export const PREFIX = "iss_v2";

const validScope = (scope: string): boolean => {
  const parts = scope.split("/");
  const [n, k] = [parts.slice(0, 1).join(""), parts.slice(1).join("/")];
  return (
    scope === "*" ||
    (parts.length === 1 && isSome(names.ns(n)) && n === n.toLowerCase()) ||
    (parts.length === 2 && isSome(names.ns(n)) && isSome(names.key(k)) && scope === scope.toLowerCase())
  );
};

const claimsShape: Decoder<Claims> = object({ tid: str, anc: array(str), acc: str, scope: str, act: array(oneOf(ACTIONS)), iat: int, exp: int });

export const decodeClaims = (u: unknown): Option<Claims> =>
  andThen(claimsShape(u), (c) =>
    isSome(names.acc(c.acc)) && c.acc === c.acc.toLowerCase() && validScope(c.scope) && c.anc.length <= MAX_DEPTH && c.exp > c.iat && c.exp - c.iat <= MAX_TTL_S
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
export type MintRequest = Readonly<{ acc: Option<string>; scope: string; act: readonly Action[]; ttl_seconds: number }>;
export type MintError = "invalid" | "forbidden";
export type MintEnv = Readonly<{ now_s: number; tid: string }>;

const drafted = (acc: string, anc: readonly string[], r: MintRequest, env: MintEnv): Result<Claims, MintError> => {
  const claims: Claims = { tid: env.tid, anc, acc, scope: r.scope, act: r.act, iat: env.now_s, exp: env.now_s + r.ttl_seconds };
  return isSome(decodeClaims(claims)) && r.act.length > 0 ? ok(claims) : err("invalid");
};

export const mint = (minter: Minter, r: MintRequest, env: MintEnv): Result<Claims, MintError> => {
  switch (minter.t) {
    case "magic":
      return r.acc.t === "some" ? drafted(r.acc.value, [], r, env) : err("invalid");
    case "token": {
      const m = minter.claims;
      const draft = drafted(m.acc, [...m.anc, m.tid], r, env);
      const allowed =
        m.act.includes("mint") &&
        (r.acc.t === "none" || r.acc.value === m.acc) &&
        within(r.scope === "*" ? "" : r.scope, m.scope) &&
        r.act.every((a) => m.act.includes(a)) &&
        env.now_s + r.ttl_seconds <= m.exp;
      return draft.t === "err" ? draft : allowed ? draft : err("forbidden");
    }
  }
};
