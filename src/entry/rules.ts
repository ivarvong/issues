// What a field of the API may hold, in one place: the requests of customers (entry/gateway.ts) and the
// operator's import (entry/import.ts) are held to the same rules.
import { chars } from "./check.ts";

export const LIMIT = { title: 256, body: 65_536, labels: 20, label: 64, person: 128, idempotency_key: 128 } as const;

export const sized = (min: number, max: number) => (s: string): boolean => s.length >= min && chars(s) <= max;
export const person = sized(1, LIMIT.person);
export const RULE = {
  title: `must be a string of 1 to ${LIMIT.title} characters that is not only spaces`,
  body: "must be a string of at most 65,536 characters",
  comment: "must be a string of 1 to 65,536 characters",
  labels: `must be a list of at most ${LIMIT.labels} different strings, each 1 to ${LIMIT.label} characters`,
  person: `must be a string of 1 to ${LIMIT.person} characters`,
  state: 'must be "open" or "closed"',
} as const;
export const titleOk = (s: string): boolean => s.trim() !== "" && chars(s) <= LIMIT.title;
export const bodyOk = (s: string): boolean => s.length <= LIMIT.body || chars(s) <= LIMIT.body;
export const commentOk = (s: string): boolean => s !== "" && bodyOk(s);
export const labelsOk = (ls: readonly string[]): boolean =>
  ls.length <= LIMIT.labels && new Set(ls).size === ls.length && ls.every(sized(1, LIMIT.label));

// An ISO 8601 timestamp with a zone. Date.parse alone takes far more ("12", "0").
// Date.parse also rolls a day that does not exist into the next month (02-30 becomes 03-02): refused here.
const isCalendarDay = (t: string): boolean => new Date(Date.UTC(Number(t.slice(0, 4)), Number(t.slice(5, 7)) - 1, Number(t.slice(8, 10)))).getUTCDate() === Number(t.slice(8, 10));
export const isIsoTime = (t: string): boolean => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(t) && Number.isFinite(Date.parse(t)) && isCalendarDay(t);
