// One production request, drawn as a waterfall from its Workers Observability trace.
//
//   node --env-file=.env bin/trace.ts <trace-id>...                      render each trace to evidence/img/<op>-<status>-<trace8>.png
//   node --env-file=.env bin/trace.ts --op issue.create [--namespace <namespace>]      render the latest request with that op (and namespace)
//   options: --name <file-stem>  --theme pro-dark|pro-slate  --minutes <look-back, default 360>  --dump
//
// Every mark comes from a span or log line of the trace: nothing is drawn that the trace does not contain.
// A cached entrypoint (ListEntry, ConfigEntry) runs in its own trace; those are found by the request's ray id
// and drawn under the gateway `fetch` that reached them. Rendering is mpljs (github.com/ivarvong/mpl).
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { registerFonts, subplots } from "mpl";
import { interRegular } from "mpl/fonts/inter-regular";
import { interSemibold } from "mpl/fonts/inter-semibold";
import type { Decoder } from "../src/core/decode.ts";
import { array, json, num, object, record, str } from "../src/core/decode.ts";
import type { Option } from "../src/core/option.ts";
import { andThen, find, getOr, head, last, lookup, map, match, none, option, orElse, some, somes } from "../src/core/option.ts";
import { deployment } from "../ops/deployment.ts";

const WORKER = deployment(process.env).worker;
registerFonts(interRegular, interSemibold);

// ---- arguments -----------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name: string): Option<string> => andThen(find(argv.map((a, i) => [a, i] as const), ([a]) => a === `--${name}`), ([, i]) => option(argv[i + 1]));
const FLAGS = ["name", "theme", "minutes", "op", "namespace"];
const ids = argv.filter((a, i) => !a.startsWith("--") && !FLAGS.some((f) => argv[i - 1] === `--${f}`));
const theme = getOr(flag("theme"), "pro-dark");
const to = Date.now();
const from = to - Number(getOr(flag("minutes"), "360")) * 60_000;
const LIMIT = 500;

// ---- telemetry -----------------------------------------------------------------------------------------
type Filter = Readonly<{ key: string; operation: string; type: string; value: string }>;
const eq = (key: string, value: string): Filter => ({ key, operation: "eq", type: "string", value });
const anything: Decoder<unknown> = (u) => some(u);
const result = object({ events: object({ events: array(anything) }) });

let failed = 0;
const query = (filters: readonly Filter[]): readonly unknown[] => {
  const body = { queryId: "adhoc", timeframe: { from, to }, view: "events", limit: LIMIT, parameters: { filters } };
  const out = execFileSync("npx", ["cf", "o11y", "telemetry", "query", "--body", JSON.stringify(body)], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 256 * 1024 * 1024,
  });
  const events = map(andThen(json(out), result), (r) => r.events.events);
  // A query that does not decode, or a full page (possibly cut short), must never read as a complete trace.
  failed += events.t === "none" || getOr(events, []).length >= LIMIT ? 1 : 0;
  return getOr(events, []);
};

const dig = (u: unknown, path: string): Option<unknown> =>
  path.split(".").reduce<Option<unknown>>((o, k) => andThen(o, (x) => andThen(record(anything)(x), (r) => lookup(r, k))), some(u));
const text = (e: unknown, path: string): string => getOr(andThen(dig(e, path), str), "");
const number = (e: unknown, path: string): Option<number> => andThen(dig(e, path), num);

// ---- the trace as data ---------------------------------------------------------------------------------
type Span = Readonly<{
  id: string;
  parent: string;
  trace: string;
  name: string;
  start: number;
  end: number;
  entrypoint: string; // the class the span ran in, "" for the gateway
  method: string;
  target: string; // jsrpc.target_kind: "fetcher" on the caller's side, "entrypoint" on the callee's
  caller: string; // the caller's span id, on the callee's side
  url: string;
  http: string;
  status: Option<number>;
  cpu: Option<number>;
  raw: unknown;
}>;
type Log = Readonly<{ span: string; method: string; outcome: string; at: number }>;

const spanOf = (e: unknown): Option<Span> =>
  text(e, "$metadata.type") === "span"
    ? andThen(number(e, "$metadata.startTime"), (start) =>
        map(number(e, "$metadata.endTime"), (end) => ({
          id: text(e, "$metadata.spanId"),
          parent: text(e, "$metadata.parentSpanId"),
          trace: text(e, "$metadata.traceId"),
          name: text(e, "$metadata.spanName"),
          start,
          end,
          entrypoint: text(e, "source.cloudflare.entrypoint"),
          method: text(e, "source.jsrpc.method"),
          target: text(e, "source.jsrpc.target_kind"),
          caller: text(e, "source.jsrpc.caller_span_id"),
          url: text(e, "source.url.full"),
          http: text(e, "source.http.request.method"),
          status: number(e, "source.http.response.status_code"),
          cpu: number(e, "source.cpu_time_ms"),
          raw: e,
        })),
      )
    : none;

const logOf = (e: unknown): Option<Log> =>
  text(e, "$metadata.type") === "cf-worker" && text(e, "source.span") !== ""
    ? some({ span: text(e, "$metadata.spanId"), method: text(e, "source.method"), outcome: text(e, "source.outcome"), at: getOr(number(e, "timestamp"), 0) })
    : none;

type Actor = "gateway" | "IssueDO" | "NamespaceDO" | "IndexShard" | "AccountDO" | "ListEntry" | "ConfigEntry" | "stream" | "other";
const COLOR: Readonly<Record<Actor, string>> = {
  gateway: "#F6821F",
  IssueDO: "#58A6FF",
  NamespaceDO: "#A5D6FF",
  IndexShard: "#39D353",
  AccountDO: "#BC8CFF",
  ListEntry: "#D2A8FF",
  ConfigEntry: "#F778BA",
  stream: "#E3B341",
  other: "#7D8590",
};
const ACTORS: readonly Actor[] = ["gateway", "IssueDO", "NamespaceDO", "IndexShard", "AccountDO", "ListEntry", "ConfigEntry", "stream"];
const actorOf = (s: string): Actor => getOr(find(ACTORS, (a) => a === s), "other");
const HOSTS: Readonly<Record<string, Actor>> = { "config.internal": "ConfigEntry", "list.internal": "ListEntry" };
const hostOf = (url: string): string => getOr(andThen(option(/^https:\/\/([^/]+)/.exec(url)), (m) => option(m[1])), "");
const pathOf = (url: string): string => decodeURIComponent(getOr(andThen(option(/^https:\/\/[^/]+(\/.*)$/.exec(url)), (m) => option(m[1])), ""));
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// What is drawn. `call`: a caller waiting on a callee. `run`: the callee's own execution, which may outlive the call.
type Row = Readonly<{ span: Span; kind: "root" | "call" | "run"; actor: Actor; label: string; note: string; depth: number }>;

const build = (events: readonly unknown[], primary: string) => {
  const spans = [...new Map(somes(events.map(spanOf)).map((s) => [s.id, s] as const)).values()];
  const logs = somes(events.map(logOf));
  const byId = new Map(spans.map((s) => [s.id, s] as const));
  const get = (id: string): Option<Span> => option(byId.get(id));
  const kids = (id: string): readonly Span[] => spans.filter((s) => s.parent === id);
  const root = find(spans, (s) => s.trace === primary && s.parent === "");

  // A cached entrypoint's trace hangs under the gateway fetch of the same URL that was open when it started.
  const fetches = spans.filter((s) => s.name === "fetch" && Object.hasOwn(HOSTS, hostOf(s.url)));
  const linked = new Map(
    spans
      .filter((s) => s.trace !== primary && s.parent === "")
      .flatMap((r): readonly (readonly [string, string])[] =>
        match(find(fetches, (f) => pathOf(f.url) === pathOf(r.url) && r.start >= f.start - 2 && r.start <= f.end + 2), {
          some: (f) => [[r.id, f.id] as const],
          none: () => [],
        }),
      ),
  );
  const parentOf = (s: Span): Option<Span> => get(s.parent === "" ? getOr(option(linked.get(s.id)), "") : s.parent);

  const callee = (c: Span): Option<Span> => find(spans, (s) => s.name === "jsrpc" && s.parent === c.id);
  const hasLogs = (id: string): boolean => logs.some((l) => l.span === id);
  const speaker = (s: Span): Option<Span> => (hasLogs(s.id) ? some(s) : andThen(parentOf(s), speaker));
  // The outcome the code logged for this call: in the callee's entrypoint span, else in the caller's own span.
  const outcomeOf = (c: Span): string => {
    const said = (id: string): Option<string> => map(last(logs.filter((l) => l.span === id && l.method === c.method)), (l) => l.outcome);
    return getOr(
      orElse(
        andThen(find(spans, (s) => s.caller === c.id), (s) => said(s.id)),
        () => andThen(andThen(parentOf(c), speaker), (s) => said(s.id)),
      ),
      "",
    );
  };

  const ms = (s: Span): string => `${Math.round(s.end - s.start)} ms`;
  const join = (parts: readonly string[]): string => parts.filter((p) => p !== "").join("  ·  ");
  const describe = (s: Span): Option<Omit<Row, "depth">> => {
    const host = hostOf(s.url);
    return s.parent === "" && s.trace === primary
      ? some({ span: s, kind: "root", actor: "gateway", label: `Gateway ${s.http}`, note: join([String(getOr(s.status, 0)), ms(s)]) })
      : s.name === "jsRpcCall" && s.target === "fetcher"
        ? some(
            match(callee(s), {
              some: (c): Omit<Row, "depth"> => ({ span: s, kind: "call", actor: actorOf(c.entrypoint), label: `${c.entrypoint}.${s.method}`, note: join([outcomeOf(s), ms(s)]) }),
              // A call with no callee span in the trace: a binding outside this Worker. `send` is a Pipelines stream.
              none: (): Omit<Row, "depth"> => ({ span: s, kind: "call", actor: s.method === "send" ? "stream" : "other", label: `${s.method === "send" ? "stream" : "binding"}.${s.method}`, note: join([outcomeOf(s), ms(s)]) }),
            }),
          )
        : s.name === "jsrpc"
          ? some({ span: s, kind: "run", actor: actorOf(s.entrypoint), label: `${s.entrypoint} runs ${s.method}`, note: "" })
          : s.name === "fetch" && Object.hasOwn(HOSTS, host)
            ? some({ span: s, kind: "call", actor: getOr(lookup(HOSTS, host), "other"), label: `${getOr(lookup(HOSTS, host), "other")} ${s.http} ${clip(pathOf(s.url), 30)}`, note: join([String(getOr(s.status, 0)), ms(s)]) })
            : s.parent === "" && s.entrypoint !== ""
              ? some({ span: s, kind: "run", actor: actorOf(s.entrypoint), label: `${s.entrypoint} runs ${s.http}`, note: "" })
              : none;
  };

  const children = (id: string): readonly Span[] =>
    [...kids(id), ...spans.filter((s) => linked.get(s.id) === id)].toSorted((a, b) => a.start === b.start ? a.id.localeCompare(b.id) : a.start - b.start);
  // SQL statements a run executed itself (not those of the objects it called).
  const sqlUnder = (id: string): readonly Span[] =>
    kids(id).flatMap((k) => (k.name.startsWith("durable_object_storage") ? [k] : k.name === "jsrpc" || (k.name === "jsRpcCall" && k.target === "fetcher") ? [] : sqlUnder(k.id)));
  const walk = (s: Span, depth: number): readonly Row[] =>
    match(describe(s), {
      some: (d) => {
        const sql = d.kind === "run" ? sqlUnder(s.id).length : 0;
        const note = d.kind === "run" ? join([sql > 0 ? `${sql} SQL` : "", match(s.cpu, { some: (c) => `cpu ${c} ms`, none: () => "" }), ms(s)]) : d.note;
        return [{ ...d, note, depth }, ...children(s.id).flatMap((k) => walk(k, depth + 1))];
      },
      none: () => children(s.id).flatMap((k) => walk(k, depth)),
    });
  const rows = match(root, { some: (r) => walk(r, 0), none: () => [] });
  const unlinked = spans.filter((s) => s.trace !== primary && s.parent === "" && !linked.has(s.id)).length;
  return { root, rows, spans, sqlUnder, traces: new Set(spans.map((s) => s.trace)).size, unlinked };
};

// ---- drawing -------------------------------------------------------------------------------------------
const nice = (span: number): number => getOr(find([1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10_000], (step) => span / step <= 8), 20_000);

const render = (primary: string): boolean => {
  const mine = query([eq("$metadata.traceId", primary)]);
  const ray = getOr(head(mine.map((e) => text(e, "$metadata.rayId")).filter((r) => r !== "")), "");
  const others = ray === "" ? [] : [...new Set(query([eq("$metadata.rayId", ray)]).map((e) => text(e, "$metadata.traceId")))].filter((t) => t !== primary && t !== "");
  const events = [...mine, ...others.flatMap((t) => query([eq("$metadata.traceId", t)]))];
  const t = build(events, primary);
  return match(t.root, {
    none: () => {
      console.error(`trace ${primary}: no root span found in the last ${Math.round((to - from) / 60_000)} minutes`);
      return false;
    },
    some: (root) => {
      const g = root.raw;
      const op = text(g, "source.op");
      const status = getOr(root.status, 0);
      const t0 = root.start;
      const answered = root.end - t0;
      const total = Math.max(1, ...t.rows.map((r) => r.span.end - t0));
      const gutter = total * 0.52; // room for the span names, left of time zero
      const tail = total * 0.24; // room for the note after the longest bar
      const step = total * 0.022; // indentation per level
      const n = t.rows.length;
      const [fig, ax] = subplots({ style: theme, rc: { "figure.figsize": [11, 1.75 + 0.36 * n], "figure.dpi": 220 } });
      const dark = theme === "pro-dark";
      const ink = dark ? "#E6EDF3" : "#1F2328";
      const muted = dark ? "#8B949E" : "#59636E";

      const ys = t.rows.map((_, i) => i);
      const runs = (i: number): boolean => getOr(map(option(t.rows[i]), (r) => r.kind === "run"), false);
      const pick = (kind: "run" | "solid"): readonly number[] => ys.filter((i) => (kind === "run") === runs(i));
      const bars = (idx: readonly number[], alpha: number, height: number): void => {
        const rs = somes(idx.map((i) => option(t.rows[i])));
        (rs.length > 0 ? [rs] : []).forEach(() =>
          ax.barh(idx, rs.map((r) => Math.max(r.span.end - r.span.start, total / 600)), { left: rs.map((r) => r.span.start - t0), color: rs.map((r) => COLOR[r.actor]), height, alpha }),
        );
      };
      bars(pick("solid"), 1, 0.42);
      bars(pick("run"), 0.42, 0.42);
      t.rows.forEach((r, i) => {
        const start = r.span.start - t0;
        const end = Math.max(r.span.end - t0, start + total / 600);
        ax.text(-gutter + r.depth * step, i, r.label, { ha: "left", va: "center", fontsize: 9, color: r.kind === "run" ? muted : ink, fontweight: r.kind === "root" ? "semibold" : "normal" });
        ax.text(end + total * 0.012, i, r.note, { ha: "left", va: "center", fontsize: 8, color: muted });
        // One tick per SQL statement the run executed, where the trace timed it.
        const sql = r.kind === "run" ? t.sqlUnder(r.span.id).map((s) => s.start - t0) : [];
        (sql.length > 0 ? [sql] : []).forEach((xs) => ax.vlines(xs, i - 0.21, i + 0.21, { color: ink, linewidth: 0.6, alpha: 0.55 }));
      });
      const late = total > answered * 1.03;
      (late ? [answered] : []).forEach((x) => {
        ax.axvline(x, { color: ink, linewidth: 0.8, linestyle: "--", alpha: 0.35 });
        ax.text(x + total * 0.008, n - 0.42, `response sent  ${Math.round(answered)} ms  ·  the rest ran after it`, { ha: "left", va: "center", fontsize: 7.5, color: muted });
      });
      const tick = nice(total);
      ax.set_yticks([]);
      ax.set_ylim(n - (late ? 0.1 : 0.4), -0.7);
      ax.set_xlim(-gutter, total + tail);
      ax.set_xticks(Array.from({ length: Math.floor(total / tick) + 1 }, (_, i) => i * tick));
      ax.grid(false, { axis: "y" });
      ax.grid(true, { axis: "x" });
      ax.set_xlabel("ms since the request reached the gateway");

      const top = 1 - 0.3 / (1.75 + 0.36 * n);
      const line = 0.27 / (1.75 + 0.36 * n);
      const touch = ["issue", "namespace", "shard", "config"].flatMap((k) => match(number(g, `source.touch.${k}`), { some: (v) => [`${k} ${v}`], none: () => [] }));
      const facts = [
        op,
        text(g, "source.outcome"),
        touch.length > 0 ? `objects touched: ${touch.join(", ")}` : "",
        text(g, "source.cache.status") === "" ? "" : `cache ${text(g, "source.cache.status")}`,
        match(number(g, "source.index_lag_ms"), { some: (v) => `indexed in ${v} ms`, none: () => "" }),
        match(number(g, "source.list.max_age"), { some: (v) => `list max-age ${v} s`, none: () => "" }),
      ].filter((s) => s !== "");
      fig.text(0.035, top, `${root.http} ${clip(text(g, "source.url.path"), 84)}   →   ${status}`, { ha: "left", va: "top", fontsize: 13, fontweight: "semibold", color: ink });
      fig.text(0.035, top - line, facts.join("   ·   "), { ha: "left", va: "top", fontsize: 9, color: muted });
      const version = text(g, "source.cloudflare.script_version.id");
      const foot = [
        `trace ${primary}`,
        `ray ${ray}`,
        new Date(t0).toISOString(),
        `version ${version.slice(0, 8)}`,
        t.traces > 1 ? `${t.traces} traces joined by ray` : "",
        `${t.spans.length} spans`,
      ].filter((s) => s !== "");
      fig.text(0.035, 0.1 / (1.75 + 0.36 * n), foot.join("   ·   "), { ha: "left", va: "bottom", fontsize: 7, color: muted });
      fig.subplots_adjust({ left: 0.035, right: 0.975, top: 1 - 0.95 / (1.75 + 0.36 * n), bottom: 0.78 / (1.75 + 0.36 * n) });

      const stem = getOr(ids.length <= 1 ? flag("name") : none, `${op === "" ? "trace" : op.replaceAll(".", "-")}-${status}-${primary.slice(0, 8)}`);
      const dir = `${import.meta.dirname}/../evidence/img`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${dir}/${stem}.png`, fig.toPNGSync());
      console.log(`evidence/img/${stem}.png  trace ${primary}  ${root.http} ${text(g, "source.url.path")} -> ${status}  rows ${n}  spans ${t.spans.length}  traces ${t.traces}${t.unlinked > 0 ? `  unlinked ${t.unlinked}` : ""}`);
      (argv.includes("--dump") ? t.rows : []).forEach((r) => console.log(`  ${"  ".repeat(r.depth)}${r.label}  [${Math.round(r.span.start - t0)}..${Math.round(r.span.end - t0)}]  ${r.note}`));
      return true;
    },
  });
};

// ---- main ----------------------------------------------------------------------------------------------
const latest = (op: string): readonly string[] => {
  const base = [eq("$metadata.service", WORKER), eq("$metadata.type", "span"), eq("op", op)];
  const hits = query([...base, ...match(flag("namespace"), { some: (namespace) => [eq("namespace", namespace)], none: () => [] })]);
  const newest = last(hits.toSorted((a, b) => getOr(number(a, "$metadata.startTime"), 0) - getOr(number(b, "$metadata.startTime"), 0)));
  return match(newest, { some: (e) => [text(e, "$metadata.traceId")], none: () => [] });
};

const wanted = [...ids, ...match(flag("op"), { some: latest, none: () => [] })];
const done = wanted.map(render);
(wanted.length === 0 ? ["usage: node bin/trace.ts <trace-id>... | --op <op> [--namespace <namespace>]  [--name <stem>] [--theme pro-dark|pro-slate] [--minutes <n>] [--dump]"] : []).forEach((u) => console.error(u));
(failed > 0 ? [`${failed} telemetry queries failed or returned a full page: the picture may be incomplete`] : []).forEach((m) => console.error(m));
process.exitCode = wanted.length > 0 && done.every(Boolean) && failed === 0 ? 0 : 1;
