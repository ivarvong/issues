// Who answered, and since when: what bin/release.ts, bin/served.ts and bin/smoke.ts hold a deployment to.
//
// A deployment reaches Cloudflare's machines one by one, and answers from those that have it are mixed with answers
// from those that do not. So a few good answers prove little: on 2026-12-23 three in a row were followed by 54 failed
// calls on a new address, and three pinned ones by 8 answers of the previous version in the next half minute. The
// same address passed once 400 in a row were good, so that is what is asked for, spread over 25 s or more.
export const STEADY = { needed: 400, at_once: 8, every_ms: 500 } as const;

// `good`: asks once. `at_once` are asked at a time, `every_ms` apart, and one bad answer starts the count again.
// True once `needed` in a row were good; false when `bound_ms` ran out first, and then the caller must fail.
export type Waiting = Readonly<{ good: () => Promise<boolean>; needed: number; at_once: number; every_ms: number; bound_ms: number; clock: () => number; pause: (ms: number) => Promise<void> }>;
export const steady = async (w: Waiting): Promise<boolean> => {
  const deadline = w.clock() + w.bound_ms;
  const from = async (run: number): Promise<boolean> => {
    const answers = await Promise.all(Array.from({ length: w.at_once }, w.good));
    const streak = answers.every(Boolean) ? run + answers.length : 0;
    const waiting = streak < w.needed && w.clock() < deadline;
    await w.pause(waiting ? w.every_ms : 0);
    return waiting ? from(streak) : streak >= w.needed;
  };
  return from(0);
};

// Whether an answer to a request pinned to a version came from another one, or does not say. Every answer to a valid
// operator's or internal token names its build, refusals included (src/entry/gateway.ts); only a 401, which is the
// answer to a token that is not valid, does not.
export const fromAnother = ({ version, status, build }: Readonly<{ version: string; status: number; build: string }>): boolean => build !== version && status !== 401;
