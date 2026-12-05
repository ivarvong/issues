"""One production trace, drawn as a sequence diagram.

    PATH_ID=issue-get-200 uv run manim -qh scene.py PathScene

Everything on screen comes from evidence/paths.json (written by bin/paths.ts from Workers Observability):
the request, the status, the spans in the order they happened, the touch counts, the trace id and the ray.
Nothing is drawn that the trace does not contain. EVIDENCE=<file> points at another catalogue.
"""

import json
import os
from pathlib import Path

from manim import (
    DOWN,
    LEFT,
    RIGHT,
    UP,
    Arrow,
    Create,
    DashedLine,
    Dot,
    FadeIn,
    FadeOut,
    Line,
    MoveAlongPath,
    RoundedRectangle,
    Scene,
    Text,
    VGroup,
    Write,
    config,
)

# ---- look ---------------------------------------------------------------------------------------------
BG = "#0D1117"
INK = "#E6EDF3"
MUTED = "#7D8590"
FAINT = "#30363D"
OK = "#3FB950"
BAD = "#F85149"
WARN = "#D29922"
SANS = "Helvetica Neue"
MONO = "Menlo"
ACTOR = {
    "client": "#E6EDF3",
    "gateway": "#F6821F",
    "IssueDO": "#58A6FF",
    "NamespaceDO": "#58A6FF",
    "IndexShard": "#39D353",
    "AccountConfigDO": "#BC8CFF",
    "ListEntry": "#D2A8FF",
    "ConfigEntry": "#D2A8FF",
    "stream": "#E3B341",
}
LABEL = {
    "client": "client",
    "gateway": "Gateway",
    "IssueDO": "IssueDO",
    "NamespaceDO": "NamespaceDO",
    "IndexShard": "IndexShard",
    "AccountConfigDO": "AccountConfig",
    "ListEntry": "ListEntry",
    "ConfigEntry": "ConfigEntry",
    "stream": "event stream",
}
SUB = {
    "client": "",
    "gateway": "Worker, uncached",
    "IssueDO": "one object per issue",
    "NamespaceDO": "one per namespace",
    "IndexShard": "index, 2+ per pool",
    "AccountConfigDO": "one per account",
    "ListEntry": "Worker, cached",
    "ConfigEntry": "Worker, cached",
    "stream": "to Basin",
}
ORDER = ["client", "gateway", "ConfigEntry", "ListEntry", "NamespaceDO", "IssueDO", "IndexShard", "AccountConfigDO", "stream"]

config.background_color = BG


def sans(s, size=22, color=INK, weight="NORMAL"):
    return Text(s, font=SANS, font_size=size, color=color, weight=weight)


def mono(s, size=16, color=MUTED):
    return Text(s, font=MONO, font_size=size, color=color)


def load():
    root = Path(__file__).resolve().parent.parent
    catalogue = json.loads(Path(os.environ.get("EVIDENCE", root / "evidence" / "paths.json")).read_text())
    wanted = os.environ.get("PATH_ID", catalogue["paths"][0]["id"])
    return catalogue["run"], next(p for p in catalogue["paths"] if p["id"] == wanted)


def status_color(status):
    return OK if status < 400 else (WARN if status < 500 else BAD)


class PathScene(Scene):
    def construct(self):
        run, p = load()
        # A message is a span with a known caller and callee. Storage and log lines annotate, they do not move.
        calls = [s for s in p["spans"] if s["kind"] != "gateway" and s.get("from") and s.get("to") and s["to"] != "storage" and s["from"] != s["to"]]
        root = next((s for s in p["spans"] if s["kind"] == "gateway"), {"start_ms": 0, "duration_ms": 0})
        answered = root["start_ms"] + root["duration_ms"]
        actors = [a for a in ORDER if a in {"client", "gateway"} | {s["from"] for s in calls} | {s["to"] for s in calls}]

        # ---- header: what was asked, what came back, what it shows -----------------------------------
        group = sans(p["group"].upper(), 15, MUTED, "BOLD")
        req = mono(f'{p["request"]["method"]} {p["request"]["path"]}', 22, INK)
        status = p["response"]["status"]
        chip_text = mono(str(status), 20, BG)
        chip = RoundedRectangle(corner_radius=0.09, width=chip_text.width + 0.36, height=0.42, stroke_width=0, fill_color=status_color(status), fill_opacity=1)
        chip_text.move_to(chip)
        claim = sans(p["claim"], 24, INK)
        if claim.width > 12.6:
            claim.scale_to_fit_width(12.6)
        group.to_corner(UP + LEFT, buff=0.45)
        req.next_to(group, DOWN, buff=0.16, aligned_edge=LEFT)
        VGroup(chip, chip_text).next_to(req, RIGHT, buff=0.3)
        claim.next_to(req, DOWN, buff=0.22, aligned_edge=LEFT)
        self.play(FadeIn(group), Write(req), run_time=0.8)
        self.play(FadeIn(chip), FadeIn(chip_text), run_time=0.3)
        self.play(FadeIn(claim, shift=0.1 * UP), run_time=0.6)

        # ---- lanes --------------------------------------------------------------------------------
        left, right, top, bottom = -6.3, 3.3, 1.55, -2.55
        xs = {a: left + i * (right - left) / max(1, len(actors) - 1) for i, a in enumerate(actors)}
        heads = VGroup()
        lines = VGroup()
        for a in actors:
            name = sans(LABEL[a], 17, ACTOR[a], "BOLD")
            sub = sans(SUB[a], 11, MUTED)
            head = VGroup(name, sub).arrange(DOWN, buff=0.06).move_to([xs[a], top + 0.28, 0])
            heads.add(head)
            lines.add(DashedLine([xs[a], top - 0.05, 0], [xs[a], bottom, 0], color=FAINT, stroke_width=2, dash_length=0.06))
        self.play(FadeIn(heads, lag_ratio=0.1), Create(lines, lag_ratio=0.1), run_time=0.9)

        # ---- the ledger: expected against observed, straight from the gateway span ---------------------
        keys = [k for k in ["touch.issue", "touch.ns", "touch.shard", "touch.config"] if k in p["observed"]]
        rows = VGroup()
        for k in keys:
            seen = p["observed"][k]
            want = p["expect"].get(k)
            agrees = want is None or want == seen
            name = sans(k.split(".")[1], 16, MUTED)
            count = mono(str(seen), 20, INK if agrees else BAD)
            note = sans("" if want is None else f"expected {want}", 12, MUTED if agrees else BAD)
            y0 = 0.55 - 0.42 * len(rows)
            name.move_to([4.55, y0, 0], aligned_edge=LEFT)
            count.move_to([5.55, y0, 0])
            note.move_to([5.85, y0, 0], aligned_edge=LEFT)
            rows.add(VGroup(name, count, note))
        title = sans("OBJECTS TOUCHED", 13, MUTED, "BOLD").move_to([4.55, 1.0, 0], aligned_edge=LEFT)
        self.play(FadeIn(title), run_time=0.3)

        # ---- messages, in the order the trace recorded them -------------------------------------------
        n = len(calls) + 3
        step = min(0.62, (top - 0.35 - bottom) / (n + 1))
        y = top - 0.45
        send = Arrow([xs["client"], y, 0], [xs["gateway"], y, 0], buff=0.06, color=INK, stroke_width=3, tip_length=0.17)
        self.play(Create(send), run_time=0.45)
        during = [s for s in calls if s["start_ms"] + s["duration_ms"] <= answered + 1]
        after = [s for s in calls if s not in during]
        for s in during + ["answer"] + after:
            y -= step
            if s == "answer":
                back = Arrow([xs["gateway"], y, 0], [xs["client"], y, 0], buff=0.06, color=status_color(status), stroke_width=3, tip_length=0.17)
                back_label = mono(f'{status}  {round(root["duration_ms"])} ms', 14, status_color(status)).next_to(back, UP, buff=0.03)
                self.play(Create(back), FadeIn(back_label), run_time=0.5)
                if after:
                    y -= 0.42
                    divider = DashedLine([left - 0.3, y, 0], [right + 0.3, y, 0], color=FAINT, stroke_width=1.5, dash_length=0.12)
                    note = sans("after the response", 12, MUTED).next_to(divider, UP, buff=0.05).align_to(divider, LEFT)
                    self.play(Create(divider), FadeIn(note), run_time=0.4)
                continue
            a, b = [xs[s["from"]], y, 0], [xs[s["to"]], y, 0]
            color = ACTOR[s["to"]]
            arrow = Arrow(a, b, buff=0.06, color=color, stroke_width=3, tip_length=0.17)
            what = s.get("method") or s["name"]
            shard = s.get("attrs", {}).get("shard", "")
            suffix = f' #{shard.rsplit("#", 1)[1]}' if "#" in shard else ""
            outcome = s.get("outcome") or ""
            tone = OK if outcome in ("ok", "", "OK") else WARN
            label = VGroup(mono(f"{what}{suffix}", 14, INK), mono(f'{outcome}  {round(s["duration_ms"])} ms'.strip(), 12, tone)).arrange(RIGHT, buff=0.18)
            label.next_to(arrow, UP, buff=0.03)
            if label.width > abs(b[0] - a[0]) - 0.2:
                label.scale_to_fit_width(max(0.9, abs(b[0] - a[0]) - 0.2))
            pulse = Dot(a, radius=0.06, color=color)
            self.play(Create(arrow), MoveAlongPath(pulse, Line(a, b)), FadeIn(label), run_time=0.55)
            self.play(FadeOut(pulse), run_time=0.1)
        self.play(FadeIn(rows, lag_ratio=0.25), run_time=0.9)

        # ---- the evidence line: where anyone can check this -----------------------------------------
        verified = p["verified"] and p["complete"]
        badge = sans("matches the production trace" if verified else "NOT VERIFIED", 15, OK if verified else BAD, "BOLD")
        cite = mono(f'trace {p["trace_id"]}   ray {p["ray"]}   {run["started"][:19]}Z   version {run.get("version", "")[:8]}', 13, MUTED)
        foot = VGroup(badge, cite).arrange(RIGHT, buff=0.4).to_edge(DOWN, buff=0.32)
        if foot.width > 13.4:
            foot.scale_to_fit_width(13.4)
        rule = Line([-7.2, -3.25, 0], [7.2, -3.25, 0], color=FAINT, stroke_width=1)
        self.play(Create(rule), FadeIn(foot, shift=0.08 * UP), run_time=0.7)
        self.wait(2.2)
