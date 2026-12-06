// Isolate-memory cache with a byte budget and oldest-first eviction (rule 16: every shared thing is bounded).
// An isolate has 128 MB in all, so a count of entries is not a bound: each entry is weighed, in estimated
// bytes, and the oldest are dropped until the total fits. Time is passed in. Callers decide how old is too old.
import type { Option } from "./core/option.ts";
import { getOr, map, option } from "./core/option.ts";

export type Aged<V> = Readonly<{ value: V; age_ms: number }>;
export type Memo<V> = Readonly<{
  get: (key: string, now: number) => Option<Aged<V>>;
  set: (key: string, value: V, now: number) => void;
}>;

export const memo = <V>({ budget_bytes, weigh }: Readonly<{ budget_bytes: number; weigh: (value: V) => number }>): Memo<V> => {
  const entries = new Map<string, Readonly<{ value: V; at: number; bytes: number }>>();
  const held = { bytes: 0 };
  const drop = (key: string): void => {
    held.bytes -= getOr(map(option(entries.get(key)), (e) => e.bytes), 0);
    entries.delete(key);
  };
  const shed = (keys: readonly string[]): void => {
    const [oldest, ...rest] = keys;
    const over = held.bytes > budget_bytes && keys.length > 0;
    return over ? (drop(String(oldest)), shed(rest)) : void 0;
  };
  return {
    get: (key, now) => map(option(entries.get(key)), (e) => ({ value: e.value, age_ms: now - e.at })),
    set: (key, value, now) => {
      const bytes = key.length * 2 + weigh(value);
      drop(key);
      // A value larger than the whole budget is not kept at all, and costs the others nothing.
      const kept = bytes <= budget_bytes;
      held.bytes += kept ? bytes : 0;
      shed([...entries.keys()]);
      return kept ? void entries.set(key, { value, at: now, bytes }) : void 0;
    },
  };
};

export const fresh = <V>(aged: Option<Aged<V>>, max_age_ms: number): Option<V> =>
  aged.t === "some" && aged.value.age_ms <= max_age_ms ? { t: "some", value: aged.value.value } : { t: "none" };
