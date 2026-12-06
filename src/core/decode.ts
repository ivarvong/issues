// Decoders: the one place untyped data (JSON, base64) becomes typed data. typeof and null live here and
// nowhere else. A decoder is total: it answers Option, never throws.
import type { Option } from "./option.ts";
import { andThen, map, none, some, somes } from "./option.ts";

export type Decoder<T> = (u: unknown) => Option<T>;

export const str: Decoder<string> = (u) => (typeof u === "string" ? some(u) : none);
export const num: Decoder<number> = (u) => (typeof u === "number" && Number.isFinite(u) ? some(u) : none);
export const int: Decoder<number> = (u) => (typeof u === "number" && Number.isInteger(u) ? some(u) : none);
export const bool: Decoder<boolean> = (u) => (typeof u === "boolean" ? some(u) : none);

export const oneOf =
  <const T extends string>(values: readonly T[]): Decoder<T> =>
  (u) => {
    const hit = values.filter((v) => v === u);
    return hit.length === 1 ? some(hit[0] as T) : none; // hit[0] exists: length is 1
  };

export const array =
  <T>(d: Decoder<T>): Decoder<readonly T[]> =>
  (u) => {
    const items: readonly Option<T>[] = Array.isArray(u) ? u.map(d) : [none];
    const values = somes(items);
    return values.length === items.length ? some(values) : none;
  };

// A field that may be missing or null: decodes to none when absent, fails only when present and wrong.
export const maybe =
  <T>(d: Decoder<T>): Decoder<Option<T>> =>
  (u) =>
    u === undefined || u === null ? some(none) : map(d(u), some);

type Shape = Readonly<Record<string, Decoder<unknown>>>;
type Decoded<S extends Shape> = { readonly [K in keyof S]: S[K] extends Decoder<infer T> ? T : never };

export const object =
  <S extends Shape>(shape: S): Decoder<Decoded<S>> =>
  (u) => {
    const source: Readonly<Record<string, unknown>> =
      typeof u === "object" && u !== null && !Array.isArray(u) ? (u as Readonly<Record<string, unknown>>) : {};
    const fields = Object.entries(shape).map(([k, d]) => map(d(source[k]), (v) => [k, v] as const));
    const values = somes(fields);
    return typeof u === "object" && u !== null && values.length === fields.length
      ? some(Object.fromEntries(values) as Decoded<S>)
      : none;
  };

export const pair =
  <A, B>(a: Decoder<A>, b: Decoder<B>): Decoder<readonly [A, B]> =>
  (u) =>
    Array.isArray(u) && u.length === 2 ? andThen(a(u[0]), (x) => map(b(u[1]), (y) => [x, y] as const)) : none;

export const json = (s: string): Option<unknown> => {
  try {
    return some(JSON.parse(s) as unknown);
  } catch {
    return none;
  }
};

// Request bytes as text. none: not UTF-8. Decoding leniently would replace the bad bytes and store something
// the client never sent.
export const utf8 = (bytes: ArrayBuffer): Option<string> => {
  try {
    return some(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return none;
  }
};
// No request needs more than a few levels of nesting, and the walks below recurse once per level: a value
// nested thousands deep would overflow the stack (it did, 2026-12-05: 24 responses of 500). Depth is checked
// level by level, so this check itself goes no deeper than MAX_DEPTH.
export const MAX_DEPTH = 16;
const childrenOf = (u: unknown): readonly unknown[] => (Array.isArray(u) ? u : typeof u === "object" && u !== null ? Object.values(u) : []);
const within = (level: readonly unknown[], left: number): boolean => level.length === 0 || (left > 0 && within(level.flatMap(childrenOf), left - 1));
export const shallow = (u: unknown): boolean => within([u], MAX_DEPTH);

// Every string in a JSON value, keys included, is text another system can read back: well-formed Unicode
// (no unpaired surrogate) and no NUL.
const sound = (s: string): boolean => s.isWellFormed() && !s.includes("\u0000");
export const soundText = (u: unknown): boolean =>
  typeof u === "string"
    ? sound(u)
    : Array.isArray(u)
      ? u.every(soundText)
      : typeof u === "object" && u !== null
        ? Object.entries(u).every(([k, v]) => sound(k) && soundText(v))
        : true;
// A JSON value written one way whatever the order of its keys or its spacing: two requests that mean the
// same thing have the same canonical text.
export const canonical = (u: unknown): string =>
  Array.isArray(u)
    ? `[${u.map(canonical).join(",")}]`
    : typeof u === "object" && u !== null
      ? `{${Object.entries(u)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
          .join(",")}}`
      : JSON.stringify(u);

// base64url <-> ASCII text. Claims and cursors are ASCII by construction.
export const b64url = (s: string): string => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
export const unb64url = (s: string): Option<string> => {
  try {
    return some(atob(s.replaceAll("-", "+").replaceAll("_", "/")));
  } catch {
    return none;
  }
};

// A JSON document stored as text (a SQL column, a path segment).
export const jsonOf =
  <T>(d: Decoder<T>): Decoder<T> =>
  (u) =>
    andThen(andThen(str(u), json), d);

export const intOf = (s: string): Option<number> => (/^-?(0|[1-9][0-9]*)$/.test(s) ? some(Number(s)) : none);

export const record =
  <T>(d: Decoder<T>): Decoder<Readonly<Record<string, T>>> =>
  (u) => {
    const entries = typeof u === "object" && u !== null && !Array.isArray(u) ? Object.entries(u) : [];
    const values = somes(entries.map(([k, v]) => map(d(v), (x) => [k, x] as const)));
    return typeof u === "object" && u !== null && !Array.isArray(u) && values.length === entries.length ? some(Object.fromEntries(values)) : none;
  };

// A PATCH field with three meanings: missing (leave it), null (clear it), a value (set it).
export const tri =
  <T>(d: Decoder<T>): Decoder<Option<Option<T>>> =>
  (u) =>
    u === undefined ? some(none) : u === null ? some(some(none)) : map(d(u), (v) => some(some(v)));

export const bytesOf = (binary: string): Uint8Array<ArrayBuffer> => Uint8Array.from(binary, (c) => c.charCodeAt(0));
export const binaryOf = (bytes: Uint8Array): string => Array.from(bytes, (b) => String.fromCharCode(b)).join("");
export const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// What a JSON object's field holds: nothing, null, or a value. PATCH and strict bodies tell the three apart.
export type Slot = Readonly<{ t: "missing" }> | Readonly<{ t: "null" }> | Readonly<{ t: "value"; value: unknown }>;
export const slot = (u: unknown): Slot => (u === undefined ? { t: "missing" } : u === null ? { t: "null" } : { t: "value", value: u });
export const anything: Decoder<unknown> = (u) => (u === undefined ? none : some(u));
// An integer written as text (a query parameter).
export const intText: Decoder<number> = (u) => andThen(str(u), intOf);
// The slot a record holds under a key. Unlike `lookup`, a stored null stays a null.
export const slotAt = (m: Readonly<Record<string, unknown>>, k: string): Slot => (Object.hasOwn(m, k) ? slot(m[k]) : { t: "missing" });

// An Option as it crosses a wire: { t: "none" } or { t: "some", value }.
export const optionOf =
  <T>(d: Decoder<T>): Decoder<Option<T>> =>
  (u) =>
    andThen(object({ t: oneOf(["some", "none"]) })(u), ({ t }) => (t === "none" ? some(none) : map(object({ value: d })(u), ({ value }) => some(value))));

// A tagged union (an ADT whose tag is `t`), decoded by its tag: one shape of field decoders per variant.
// The shapes are data, so the name of every variant and of each of its fields can be read back (bin/rpc-lock.ts).
type Tagged = Readonly<{ t: string }>;
export type Variants<M extends Tagged> = { readonly [K in M["t"]]: { readonly [F in Exclude<keyof Extract<M, Readonly<{ t: K }>>, "t">]: Decoder<Extract<M, Readonly<{ t: K }>>[F]> } };
export const variant =
  <M extends Tagged>(shapes: Variants<M>): Decoder<M> =>
  (u) =>
    andThen(object({ t: str })(u), ({ t }) =>
      Object.hasOwn(shapes, t) ? map(object((shapes as Readonly<Record<string, Shape>>)[t] as Shape)(u), (fields) => ({ ...fields, t }) as unknown as M) : none,
    );
