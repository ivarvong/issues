// Workers Analytics Engine: one data point per gateway request, in the dataset `issues_requests`, written
// once the request's status and op are final. It is the source of the SLI and the error budget (bin/q.ts):
// Analytics Engine keeps three months and answers SQL, where Workers Observability keeps seven days and
// counts events. The wide event stays the debugging record; this point is a narrow copy of six of its fields.
// Never a token, a body, a title, an operation id, a request id or free text: the account, closed vocabularies
// and two numbers.
import type { Attrs } from "./telemetry.ts";

export const DATASET = "issues_requests";

// Where each field lands. bin/q.ts reads the dataset through these names, so the layout is said once.
// Append only: a column once written keeps its meaning for the dataset's three months.
export const COLUMN = {
  account: "index1", // the account, or "(none)" for a request with none (an operator's, a refused one)
  op: "blob1",
  status_class: "blob2", // "2xx" .. "5xx"
  route: "blob3", // the route's kind (src/entry/route.ts), "unknown" for no endpoint
  internal: "blob4", // "true" for an account named internal-*: the tooling's (smoke, canary, sweeps)
  faulted: "blob5", // "true" when a fault rule was armed for the request (docs/chaos.md)
  status: "double1",
  answer_ms: "double2",
} as const;

export type RequestPoint = Readonly<{ account: string; op: string; status: number; route: string; internal: boolean; faulted: boolean; answer_ms: number }>;
type Dataset = Readonly<{ writeDataPoint: (point: AnalyticsEngineDataPoint) => void }>;

// An index is at most 96 bytes; an account name is at most 64 characters of a-z 0-9 . _ -.
const MAX_INDEX = 64;

// writeDataPoint returns at once and the runtime writes in the background. It is never awaited and must never
// fail a request: a throw is swallowed and said on the request's wide event, `analytics.write`.
export const writeRequest = ({ dataset, point }: Readonly<{ dataset: Dataset; point: RequestPoint }>): Attrs => {
  const written: { attrs: Attrs } = { attrs: { "analytics.write": "ok" } };
  try {
    dataset.writeDataPoint({
      indexes: [point.account.slice(0, MAX_INDEX)],
      blobs: [point.op, `${Math.floor(point.status / 100)}xx`, point.route, String(point.internal), String(point.faulted)],
      doubles: [point.status, point.answer_ms],
    });
  } catch (error: unknown) {
    written.attrs = { "analytics.write": "failed", "analytics.error": error instanceof Error ? error.name : "unknown" };
  }
  return written.attrs;
};
