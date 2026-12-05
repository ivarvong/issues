// Isolate-memory cache with a maximum entry count and oldest-first eviction (rule 16: every shared
// thing is bounded). Time is passed in. Callers decide how old is too old.
import type { Option } from "./core/option.ts";
import { map, option } from "./core/option.ts";

export type Aged<V> = Readonly<{ value: V; age_ms: number }>;
export type Memo<V> = Readonly<{
  get: (key: string, now: number) => Option<Aged<V>>;
  set: (key: string, value: V, now: number) => void;
}>;

export const memo = <V>(max: number): Memo<V> => {
  const entries = new Map<string, Readonly<{ value: V; at: number }>>();
  return {
    get: (key, now) => map(option(entries.get(key)), (e) => ({ value: e.value, age_ms: now - e.at })),
    set: (key, value, now) => {
      entries.delete(key);
      [...entries.keys()].slice(0, Math.max(0, entries.size - max + 1)).forEach((old) => entries.delete(old));
      entries.set(key, { value, at: now });
    },
  };
};

export const fresh = <V>(aged: Option<Aged<V>>, max_age_ms: number): Option<V> =>
  aged.t === "some" && aged.value.age_ms <= max_age_ms ? { t: "some", value: aged.value.value } : { t: "none" };
