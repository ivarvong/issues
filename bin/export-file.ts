// An account's export as a local file (README "Export", docs/export.md): written by bin/export.ts, read by
// bin/restore.ts and bin/drill.ts.
//
// The file is NDJSON, one JSON object a line:
//   {"kind":"export","id":"<uuid>","began_at":"..."}   first: the export's own id
//   {"kind":"namespace",...} {"kind":"issue",...} {"kind":"comment",...}   the items, in the order the API gave them
//   {"kind":"cursor","next":"/v1/export?..."}          after each page: where the next page starts
//   {"kind":"end","items":n}                            last: the export is whole
// A file with no `end` line is an export that stopped. It is taken up again from its last `cursor` line: what
// follows that line is a page that was not written whole, and is dropped.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { anything, array, json, object, oneOf, record, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, getOr, map, none, option, some, somes } from "../src/core/option.ts";
import type { Api, Held, Item } from "./transfer.ts";
import { NOTHING, errorCode, heldOf, kindOf, request } from "./transfer.ts";

export const itemsIn = (file: string): readonly Item[] => somes(readFileSync(file, "utf8").split("\n").map((text) => andThen(json(text), record(anything))));
export const heldIn = (file: string): Held => heldOf(itemsIn(file));
const pageOf = object({ items: array(record(anything)) });
const nextOf = (link: string): Option<string> => andThen(option(/<([^>]+)>; rel="next"/.exec(link)), (found) => map(option(found[1]), (url) => `${new URL(url).pathname}${new URL(url).search}`));

export type Exported = Readonly<{ ok: boolean; items: number; pages: number; why: string }>;
type Progress = Readonly<{ next: Option<string>; items: number; pages: number }>;
const pages = async ({ api, file, progress }: Readonly<{ api: Api; file: string; progress: Progress }>): Promise<Exported> => {
  const got = progress.next.t === "some" ? await request({ api, method: "GET", path: progress.next.value, body: none, headers: {} }) : NOTHING;
  const page = andThen(got.body, pageOf);
  const next = nextOf(got.link);
  const items = progress.items + getOr(map(page, (p) => p.items.length), 0);
  // A page goes into the file whole, with the line that says where the next one starts, in one write.
  (got.status === 200 && page.t === "some" ? [page.value.items] : []).forEach((given) =>
    appendFileSync(file, [...given, next.t === "some" ? { kind: "cursor", next: next.value } : { kind: "end", items }].map((line) => `${JSON.stringify(line)}\n`).join("")),
  );
  return progress.next.t === "none"
    ? { ok: true, items: progress.items, pages: progress.pages, why: "" }
    : got.status !== 200 || page.t === "none"
      ? { ok: false, items: progress.items, pages: progress.pages, why: `GET /v1/export answered ${got.status} ${errorCode(got)}` }
      : pages({ api, file, progress: { next, items, pages: progress.pages + 1 } });
};
// The account's export into `file`. A file that is there already is gone on with: from its last `cursor`
// line, or not at all when it has its `end`.
export const exportTo = async ({ api, file, per_page }: Readonly<{ api: Api; file: string; per_page: number }>): Promise<Exported> => {
  const had = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line !== "") : [];
  const kinds = had.map((line) => getOr(map(andThen(json(line), record(anything)), kindOf), ""));
  // A file that is there and is not an export is left alone.
  const ours = had.length === 0 || kinds[0] === "export";
  const ended = kinds.includes("end");
  const kept = had.length === 0 ? [JSON.stringify({ kind: "export", id: crypto.randomUUID(), began_at: new Date().toISOString() })] : ended ? had : had.slice(0, Math.max(1, kinds.lastIndexOf("cursor") + 1));
  (ours && !ended ? [kept] : []).forEach((whole) => writeFileSync(file, whole.map((line) => `${line}\n`).join("")));
  const resumed = andThen(andThen(option(kept.at(-1)), json), (line) => map(object({ kind: oneOf(["cursor"] as const), next: str })(line), (cursor) => cursor.next));
  const held = kept.filter((_line, index) => ["namespace", "issue", "comment"].includes(getOr(option(kinds[index]), ""))).length;
  return !ours
    ? { ok: false, items: 0, pages: 0, why: "the file exists and is not an export: nothing was written" }
    : ended
      ? { ok: true, items: held, pages: 0, why: "" }
      : pages({ api, file, progress: { next: some(getOr(resumed, `/v1/export?per_page=${per_page}`)), items: held, pages: 0 } });
};
