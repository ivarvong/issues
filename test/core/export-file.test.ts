// bin/export-file.ts: an export that stops is gone on with from its last whole page, and holds each item once.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { exportTo, heldIn } from "../../bin/export-file.ts";
import type { Api } from "../../bin/transfer.ts";

test("an export file that stopped part way is taken up from its last cursor line: whole, each item once, and a file that is not an export is left alone", async () => {
  const directory = mkdtempSync(join(tmpdir(), "issues-export-test-"));
  const file = join(directory, "account.ndjson");
  // Three pages of an account. The second answers 400 until `healed`.
  const state = { healed: false, asked: [] as string[] };
  const pages: Readonly<Record<string, Readonly<{ items: readonly unknown[]; next: string }>>> = {
    "": { items: [{ kind: "namespace", name: "one", state: "active" }, { kind: "issue", namespace: "one", key: "a", title: "A", body: "", state: "open", labels: [], creator: "x", comment_count: 1 }], next: "p2" },
    p2: { items: [{ kind: "comment", namespace: "one", key: "a", seq: 1, author: "x", body: "hello" }], next: "p3" },
    p3: { items: [{ kind: "issue", namespace: "one", key: "b", title: "B", body: "", state: "closed", labels: ["l"], creator: "x", comment_count: 0 }], next: "" },
  };
  const api: Api = {
    base: "https://issues.test",
    token: "not-a-token",
    budget: { sent: 0, cap: 20 },
    send: (url) => {
      const after = new URL(url).searchParams.get("after") === "p2" ? "p2" : new URL(url).searchParams.get("after") === "p3" ? "p3" : "";
      state.asked.push(after);
      const page = pages[after];
      const broken = after === "p2" && !state.healed;
      return Promise.resolve(
        broken || !page ? new Response(JSON.stringify({ error: { code: "invalid" } }), { status: 400 }) : new Response(JSON.stringify({ items: page.items }), { status: 200, headers: page.next === "" ? {} : { link: `<https://issues.test/v1/export?per_page=2&after=${page.next}>; rel="next"` } }),
      );
    },
  };
  const stopped = await exportTo({ api, file, per_page: 2 });
  expect([stopped.ok, stopped.items, heldIn(file).whole]).toEqual([false, 2, false]);
  // A page half written when the tool died: dropped when the export is gone on with.
  writeFileSync(file, `${readFileSync(file, "utf8")}{"kind":"comment","namespace":"one","key":"a","seq":1,"author":"x","bo`);
  state.healed = true;
  const whole = await exportTo({ api, file, per_page: 2 });
  const held = heldIn(file);
  expect([whole.ok, whole.items, held.whole, held.unread, held.namespaces.length, held.issues.map((issue) => issue.key), held.comments.map((comment) => comment.body)]).toEqual([true, 4, true, 0, 1, ["a", "b"], ["hello"]]);
  // The first page was asked for once: the second run began at the cursor.
  expect(state.asked).toEqual(["", "p2", "p2", "p3"]);
  // Whole already: nothing is asked. And another file is not written over.
  const sent = api.budget.sent;
  expect([(await exportTo({ api, file, per_page: 2 })).ok, api.budget.sent - sent]).toEqual([true, 0]);
  const other = join(directory, "notes.txt");
  writeFileSync(other, "not an export\n");
  expect([(await exportTo({ api, file: other, per_page: 2 })).ok, readFileSync(other, "utf8")]).toEqual([false, "not an export\n"]);
  rmSync(directory, { recursive: true, force: true });
});
