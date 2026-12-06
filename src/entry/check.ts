// The request contract, as data. A body or a query string is decoded against a declared set of fields:
//   - a name that is not declared is refused, and the refusal names it (nothing is silently ignored);
//   - a declared field that breaks its rule is refused, and the refusal names the field and the rule.
// Every refusal has two texts: `message` for the client (may quote the client's own field name) and `reason`
// for telemetry (fixed text only, never request content).
import type { Decoder } from "../core/decode.ts";
import type { Slot } from "../core/decode.ts";
import { anything, record, slotAt } from "../core/decode.ts";
import type { Option } from "../core/option.ts";
import { head, none, some } from "../core/option.ts";
import type { Result } from "../core/types.ts";
import { err, ok } from "../core/types.ts";

export type Refusal = Readonly<{ reason: string; message: string }>;
// A check answers the value, or the rule it broke ("must be 1 to 256 characters").
export type Check<T> = (s: Slot) => Result<T, string>;

// Length as people count it: code points, so one emoji is one character.
export const chars = (s: string): number => s.replaceAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "_").length;

const yes = (): boolean => true;

// Present and valid. Missing or null breaks the rule.
export const required =
  <T>(d: Decoder<T>, rule: string, good: (t: T) => boolean = yes): Check<T> =>
  (s) => {
    const v = s.t === "value" ? d(s.value) : none;
    return v.t === "some" && good(v.value) ? ok(v.value) : err(rule);
  };

// Missing, or present and valid. Null breaks the rule.
export const optional =
  <T>(d: Decoder<T>, rule: string, good: (t: T) => boolean = yes): Check<Option<T>> =>
  (s) => {
    const v = s.t === "value" ? d(s.value) : none;
    return s.t === "missing" ? ok(none) : v.t === "some" && good(v.value) ? ok(some(v.value)) : err(rule);
  };

// Missing or null (both mean "none"), or present and valid.
export const orNull =
  <T>(d: Decoder<T>, rule: string, good: (t: T) => boolean = yes): Check<Option<T>> =>
  (s) => {
    const v = s.t === "value" ? d(s.value) : none;
    return s.t === "value" ? (v.t === "some" && good(v.value) ? ok(some(v.value)) : err(rule)) : ok(none);
  };

// A PATCH field with three meanings: missing (leave it), null (clear it), a value (set it).
export const clearable =
  <T>(d: Decoder<T>, rule: string, good: (t: T) => boolean = yes): Check<Option<Option<T>>> =>
  (s) => {
    const v = s.t === "value" ? d(s.value) : none;
    return s.t === "missing" ? ok(none) : s.t === "null" ? ok(some(none)) : v.t === "some" && good(v.value) ? ok(some(some(v.value))) : err(rule);
  };

type Spec = Readonly<Record<string, Check<unknown>>>;
type Out<S extends Spec> = { readonly [K in keyof S]: S[K] extends Check<infer T> ? T : never };

// A client-chosen name, made safe to quote back.
const quoted = (name: string): string => name.replaceAll(/[^A-Za-z0-9_.-]/g, "?").slice(0, 64);

const strict =
  (noun: "field" | "parameter") =>
  <S extends Spec>(spec: S) =>
  (source: Readonly<Record<string, unknown>>): Result<Out<S>, Refusal> => {
    const known = Object.keys(spec);
    const unknown = head(Object.keys(source).filter((k) => !known.includes(k)));
    const checked = Object.entries(spec).map(([k, check]) => ({ k, result: check(slotAt(source, k)) }));
    const broken = head(checked.flatMap(({ k, result }) => (result.t === "err" ? [{ k, rule: result.error }] : [])));
    return unknown.t === "some"
      ? err({
          reason: `unknown ${noun}`,
          message: `unknown ${noun} \`${quoted(unknown.value)}\`. ${known.length === 0 ? `This endpoint takes no ${noun}s` : `Known ${noun}s: ${known.join(", ")}`}`,
        })
      : broken.t === "some"
        ? err({ reason: `${broken.value.k} ${broken.value.rule}`, message: `\`${broken.value.k}\` ${broken.value.rule}` })
        : // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every key of the spec was checked just above
          ok(Object.fromEntries(checked.flatMap(({ k, result }) => (result.t === "ok" ? [[k, result.value] as const] : []))) as Out<S>);
  };

// A JSON body: must be an object, with declared fields only.
export const fields =
  <S extends Spec>(spec: S) =>
  (body: Option<unknown>): Result<Out<S>, Refusal> => {
    const source = body.t === "some" ? record(anything)(body.value) : none;
    return source.t === "some"
      ? strict("field")(spec)(source.value)
      : err({ reason: "body is not a JSON object", message: "the body must be a JSON object in UTF-8, nested at most 16 levels, with no NUL and no unpaired surrogate in any string, and at most 512 KiB" });
  };

// A query string: declared parameters only, each at most once.
export const params =
  <S extends Spec>(spec: S) =>
  (query: URLSearchParams): Result<Out<S>, Refusal> => {
    const names = [...query.keys()];
    const twice = head(names.filter((k, i) => names.indexOf(k) !== i));
    // Bytes that are not UTF-8 arrive here already replaced by U+FFFD. Such a value can match nothing stored.
    const unsound = head([...query.entries()].filter(([, v]) => v.includes("\uFFFD") || v.includes("\u0000")).map(([k]) => k));
    return twice.t === "some"
      ? err({ reason: "parameter given twice", message: `parameter \`${quoted(twice.value)}\` is given more than once` })
      : unsound.t === "some"
        ? err({ reason: "parameter not text", message: `parameter \`${quoted(unsound.value)}\` must be valid UTF-8 with no NUL` })
        : strict("parameter")(spec)(Object.fromEntries(query.entries()));
  };
