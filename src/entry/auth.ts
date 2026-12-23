// Token verification at the edge of core/token.ts: hashing and the MAC need WebCrypto, everything
// decided about a token is decided in core. Verifying a token on a warm isolate performs no I/O;
// only the revocation record is read, through the cache. `arrive` says whether that read has to be waited for.
import { memo, fresh } from "../cache.ts";
import { binaryOf, b64url, bytesOf, hexOf, object, str, unb64url } from "../core/decode.ts";
import * as names from "../core/names.ts";
import type { Option } from "../core/option.ts";
import { andThen, getOr, map, match, none, some } from "../core/option.ts";
import * as T from "../core/token.ts";
import type { Touched } from "../core/types.ts";
import type { LoadedAccount, LoadedRuleset } from "./config.ts";
import { loadOverrides, loadRuleset, readRevocations, trustsRevocations } from "./config.ts";

const text = new TextEncoder();

export const sha256Hex = async (s: string): Promise<string> => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", text.encode(s))));

// Keys are Worker secrets TOKEN_KEY_{kid}.
const keyFor = async (env: Cloudflare.Env, kid: string): Promise<Option<CryptoKey>> => {
  const name = `TOKEN_KEY_${kid}`;
  const secret = map(object({ [name]: str })(env), (e) => String(e[name]));
  return secret.t === "some"
    ? some(await crypto.subtle.importKey("raw", text.encode(secret.value), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]))
    : none;
};

export const sign = async (env: Cloudflare.Env, kid: string, claims: T.Claims): Promise<Option<string>> => {
  const key = await keyFor(env, kid);
  const input = T.signingInput(kid, claims);
  return key.t === "some"
    ? some(`${input}.${b64url(binaryOf(new Uint8Array(await crypto.subtle.sign("HMAC", key.value, text.encode(input)))))}`)
    : none;
};

// crypto.subtle.verify compares the MAC in constant time.
const macOk = async (env: Cloudflare.Env, p: T.Parsed): Promise<boolean> => {
  const key = await keyFor(env, p.kid);
  const mac = unb64url(p.mac);
  return key.t === "some" && mac.t === "some" ? crypto.subtle.verify("HMAC", key.value, bytesOf(mac.value), text.encode(p.signing_input)) : false;
};

// A magic token is one of a fixed list of admin tokens, held as SHA-256 hashes. Compared in constant time.
const isMagic = (env: Cloudflare.Env, hash: string): boolean =>
  env.MAGIC_TOKEN_HASHES.split(",")
    .map((h) => h.trim().toLowerCase())
    .map((h) => h.length === hash.length && crypto.subtle.timingSafeEqual(text.encode(h), text.encode(hash)))
    .some((hit) => hit);

// The two feature-flag records for a token's account, loaded while its revocations are read. The promise
// always resolves, within LIMITS.rpc_flags_ms: a record that could not be read is a value, never a failure.
export type FlagRecords = Readonly<{ ruleset: LoadedRuleset; account: LoadedAccount }>;
// `account`: what the account is called, for the request's event ("" while it is not known: `arrive`).
export type Principal = Readonly<{ t: "magic" }> | Readonly<{ t: "token"; claims: T.Claims; account_id: names.AccountId; account: string; flags: Promise<FlagRecords> }>;
export type Authn =
  | Readonly<{ t: "ok"; principal: Principal; touched: Touched }>
  | Readonly<{ t: "denied"; status: 401 | 503; code: string; touched: Touched }>;
export type Admitted = Extract<Authn, { t: "ok" }>;
// What is known of a request's token once everything that needs no I/O has been checked.
// `decided`: the whole answer. Nothing had to be waited for (no token, a bad one, an operator's, or this
// isolate holds a copy of the account's revocation record it decides by), or it was waited for here.
// `pending`: the token's MAC is good, it has not expired, and the isolate holds no such copy: the record is
// being read, and `checked` is the answer once it has been. `presumed` is what `checked` will be if the token
// is not revoked, less what the record says: what reading it touched, and what the account is called. Only the gateway's reads of one thing act on it
// (entry/gateway.ts `authenticated`); nothing is released to the client before `checked`.
export type Arriving =
  | Readonly<{ t: "decided"; authn: Authn }>
  | Readonly<{ t: "pending"; claims: T.Claims; presumed: Admitted; checked: Promise<Authn> }>;

// RFC 6750: the credential arrives in the Authorization header with the Bearer scheme, and nowhere else
// (no query parameter, no body field, no cookie, no custom header). The scheme name is case-insensitive.
const bearer = (header: Option<string>): Option<string> => andThen(header, (h) => (/^bearer /i.test(h) ? some(h.slice(7).trim()) : none));

// Verified claims, keyed by the token's hash, for at most 5 minutes. Expiry and revocation are still
// checked on every request.
// Weights are estimates of the bytes a value holds in memory, rounded up.
const verified = memo<T.Claims>({ budget_bytes: 8 * 1024 * 1024, weigh: (c) => 600 + 100 * c.ancestors.length + 2 * c.scope.length });

const claimsOf = async ({ env, token, hash, now }: Readonly<{ env: Cloudflare.Env; token: string; hash: string; now: number }>): Promise<Option<T.Claims>> => {
  const held = fresh(verified.get(hash, now), 5 * 60_000);
  const parsed = held.t === "some" ? none : T.parse(token);
  const good = parsed.t === "some" && (await macOk(env, parsed.value)) ? some(parsed.value.claims) : none;
  map(good, (claims) => verified.set(hash, claims, now));
  return held.t === "some" ? held : good;
};

// Whether the caller is one of the service's own (an operator, or a token of an internal account), by the token alone:
// no I/O, so a revoked token still counts until it expires. For what may be said to them in an answer that gives
// nothing else away (entry/gateway.ts `early`), and never for what a request may do.
export const isOwn = async ({ env, header, now }: Readonly<{ env: Cloudflare.Env; header: Option<string>; now: number }>): Promise<boolean> => {
  const token = bearer(header);
  const hash = token.t === "some" ? await sha256Hex(token.value) : "";
  const magic = token.t === "some" && isMagic(env, hash);
  const claims = token.t === "some" && !magic ? await claimsOf({ env, token: token.value, hash, now }) : none;
  const internal = map(claims, (c) => T.validity(c, now, T.noRevocations) === "valid" && getOr(map(names.accountId(c.account_id), names.internal), false));
  return magic || getOr(internal, false);
};

// `known`: told the account as soon as the token's MAC is good, before anything is read for it.
export const arrive = async ({ ctx, env, header, now, known }: Readonly<{ ctx: ExecutionContext; env: Cloudflare.Env; header: Option<string>; now: number; known: (account_id: names.AccountId) => void }>): Promise<Arriving> => {
  const token = bearer(header);
  const hash = token.t === "some" ? await sha256Hex(token.value) : "";
  const magic = token.t === "some" && isMagic(env, hash);
  const claims = token.t === "some" && !magic ? await claimsOf({ env, token: token.value, hash, now }) : none;
  const account_id = andThen(claims, (c) => names.accountId(c.account_id));
  const home = getOr(map(claims, (c): T.Place => ({ jurisdiction: c.jurisdiction, location_hint: c.location_hint })), T.ANYWHERE);
  map(account_id, known);
  // The token's MAC is good, so its account is known: the flag records are asked for now, alongside the
  // revocations, and awaited only where a flag is used.
  const flags = map(account_id, async (a): Promise<FlagRecords> => {
    const [ruleset, overrides] = await Promise.all([loadRuleset(ctx, now), loadOverrides({ ctx, place: home, account_id: a, now })]);
    return { ruleset, account: overrides };
  });
  const denied = (status: 401 | 503, code: string): Authn => ({ t: "denied", status, code, touched: [] });
  const decided = (authn: Authn): Arriving => ({ t: "decided", authn });
  return magic
    ? decided({ t: "ok", principal: { t: "magic" }, touched: [] })
    : claims.t === "none" || account_id.t === "none" || flags.t === "none"
      ? decided(denied(401, "invalid_token"))
      : (() => {
          const admitted = (touched: Touched, account: string): Admitted => ({ t: "ok", principal: { t: "token", claims: claims.value, account_id: account_id.value, account, flags: flags.value }, touched });
          // An expired token is waited for as it always was: only a token good in every other way is `pending`.
          const waits = T.validity(claims.value, now, T.noRevocations) === "valid" && !trustsRevocations({ place: home, account_id: account_id.value, now });
          const checked = readRevocations({ ctx, place: home, account_id: account_id.value, now }).then((revocations) =>
            match(revocations, {
              // Unreadable and no copy under an hour old: fail closed.
              none: () => denied(503, "revocations_unavailable"),
              some: (r): Authn => {
                switch (T.validity(claims.value, now, r.value)) {
                  case "valid":
                    return admitted(r.touched, r.value.name);
                  case "expired":
                    return denied(401, "token_expired");
                  case "revoked":
                    return denied(401, "token_revoked");
                }
              },
            }),
          );
          return waits ? { t: "pending", claims: claims.value, presumed: admitted([], ""), checked } : checked.then(decided);
        })();
};
