// Option: the only way this codebase says "maybe". This file is the one place null and undefined appear:
// they are converted here, at the edge of the language, and never travel further.

export type Option<T> = Readonly<{ t: "some"; value: T }> | Readonly<{ t: "none" }>;

export const none: Option<never> = { t: "none" };
export const some = <T>(value: T): Option<T> => ({ t: "some", value });

export const option = <T>(x: T | null | undefined): Option<T> => (x === null || x === undefined ? none : some(x));
export const nullable = <T>(o: Option<T>): T | null => (o.t === "some" ? o.value : null);

export const match = <T, R>(o: Option<T>, on: Readonly<{ some: (value: T) => R; none: () => R }>): R =>
  o.t === "some" ? on.some(o.value) : on.none();

export const map = <T, R>(o: Option<T>, f: (value: T) => R): Option<R> => (o.t === "some" ? some(f(o.value)) : none);
export const andThen = <T, R>(o: Option<T>, f: (value: T) => Option<R>): Option<R> => (o.t === "some" ? f(o.value) : none);
export const getOr = <T>(o: Option<T>, fallback: T): T => (o.t === "some" ? o.value : fallback);
export const orElse = <T>(o: Option<T>, other: () => Option<T>): Option<T> => (o.t === "some" ? o : other());
export const when = <T>(cond: boolean, value: () => T): Option<T> => (cond ? some(value()) : none);
export const isSome = <T>(o: Option<T>): boolean => o.t === "some";
export const is = <T>(o: Option<T>, value: T): boolean => o.t === "some" && o.value === value;

export const head = <T>(xs: readonly T[]): Option<T> => option(xs[0]);
export const last = <T>(xs: readonly T[]): Option<T> => option(xs[xs.length - 1]);
export const find = <T>(xs: readonly T[], p: (x: T) => boolean): Option<T> => option(xs.find(p));
export const lookup = <V>(m: Readonly<Record<string, V>>, k: string): Option<V> => (Object.hasOwn(m, k) ? option(m[k]) : none);
export const somes = <T>(xs: readonly Option<T>[]): readonly T[] => xs.flatMap((o) => (o.t === "some" ? [o.value] : []));
