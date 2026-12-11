#!/usr/bin/env python3
"""
Generate publication-grade Benchmark v2.0 figures from Arena JSON reports.

Reads the verified Arena v2.0 JSON reports under benchmarks/results/ and writes
three high-DPI figures into docs/images/:
  1. docs/images/benchmark-trackA-lifecycle.png  (Pareto frontier + dual-model Track A)
  2. docs/images/benchmark-idle-tax.png          (0 -> 10 -> 30 memory idle prompt tax curves)
  3. docs/images/benchmark-longmemeval.png       (Official LongMemEval-S 50q Pareto + 5-category breakdown)
"""

from __future__ import annotations

import glob
import json
from pathlib import Path
from typing import Any

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches
from matplotlib.lines import Line2D
import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
RESULTS_DIR = REPO_ROOT / "benchmarks" / "results"
OUT_DIR = REPO_ROOT / "docs" / "images"

# Colorblind-safe publication palette
PALETTE = {
    "pi-claude-memory": "#2563EB",                 # Signature cobalt blue (hero)
    "npm:pi-total-recall@1.9.2": "#0D9488",        # Teal
    "npm:@amaster.ai/pi-memory@0.1.46": "#D97706", # Warm amber
    "npm:pi-memory@0.4.2": "#E11D48",              # Rose coral
    "npm:pi-hermes-memory@0.11.0": "#7C3AED",      # Violet
    "none": "#94A3B8",                             # Cool slate gray
}

SHORT_NAME = {
    "pi-claude-memory": "pi-atlas-memory",
    "pi-atlas-memory": "pi-atlas-memory",
    "npm:pi-total-recall@1.9.2": "pi-total-recall",
    "npm:@amaster.ai/pi-memory@0.1.46": "@amaster/pi-memory",
    "npm:pi-memory@0.4.2": "pi-memory",
    "npm:pi-hermes-memory@0.11.0": "pi-hermes-memory",
    "none": "none (baseline)",
}

MARKERS = {
    "pi-claude-memory": "o",
    "npm:pi-total-recall@1.9.2": "s",
    "npm:@amaster.ai/pi-memory@0.1.46": "D",
    "npm:pi-memory@0.4.2": "^",
    "npm:pi-hermes-memory@0.11.0": "P",
    "none": "X",
}

TEXT_DARK = "#0F172A"
TEXT_MUTED = "#475569"
GRID_COLOR = "#E2E8F0"
BORDER_COLOR = "#CBD5E1"
BG_CARD = "#FFFFFF"
IDEAL_FILL = "#ECFDF5"
IDEAL_EDGE = "#A7F3D0"


def configure_style() -> None:
    plt.rcParams.update({
        "font.family": "sans-serif",
        "font.sans-serif": ["Segoe UI", "Arial", "DejaVu Sans"],
        "axes.edgecolor": BORDER_COLOR,
        "axes.linewidth": 0.9,
        "axes.labelcolor": TEXT_DARK,
        "axes.titlecolor": TEXT_DARK,
        "xtick.color": TEXT_MUTED,
        "ytick.color": TEXT_MUTED,
        "text.color": TEXT_DARK,
        "figure.facecolor": BG_CARD,
        "axes.facecolor": BG_CARD,
        "savefig.facecolor": BG_CARD,
        "savefig.dpi": 240,
    })


def load_latest_report(subdir: str) -> dict[str, Any]:
    pattern = str(RESULTS_DIR / subdir / "*-arena.json")
    matches = sorted(glob.glob(pattern))
    if not matches:
        raise FileNotFoundError(f"No Arena JSON report found matching {pattern}")
    with open(matches[-1], "r", encoding="utf-8") as fh:
        return json.load(fh)


def overlay_plugin_suite(base: dict[str, Any], override_subdir: str, suite_name: str, plugin: str = "pi-claude-memory") -> dict[str, Any]:
    """Replace one plugin's suite scorecard & traces with a newer post-fix single-plugin run if present."""
    matches = sorted(glob.glob(str(RESULTS_DIR / override_subdir / "*-arena.json")))
    if not matches:
        return base
    override = load_latest_report(override_subdir)
    new_suite = find_suite(override, plugin, suite_name)
    for card in base["scorecards"]:
        if card["plugin"] == plugin:
            card["suites"] = [new_suite if s["suite"] == suite_name else s for s in card["suites"]]
            break
    if "traces" in base and "traces" in override:
        override_traces = [t for t in override["traces"] if t["plugin"] == plugin and t.get("suite") == suite_name]
        if override_traces:
            base["traces"] = [
                t for t in base["traces"] if not (t["plugin"] == plugin and t.get("suite") == suite_name)
            ] + override_traces
    return base


def find_suite(report: dict[str, Any], plugin: str, suite_name: str) -> dict[str, Any]:
    for card in report["scorecards"]:
        if card["plugin"] == plugin:
            for s in card["suites"]:
                if s["suite"] == suite_name:
                    return s
    raise KeyError(f"Missing suite {suite_name} for {plugin}")


def style_axes(ax: plt.Axes, grid_axis: str = "both") -> None:
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.spines["left"].set_color(BORDER_COLOR)
    ax.spines["bottom"].set_color(BORDER_COLOR)
    ax.grid(True, axis=grid_axis, linestyle="--", linewidth=0.7, color=GRID_COLOR, alpha=0.9, zorder=0)
    ax.set_axisbelow(True)
    ax.tick_params(labelsize=9.5, length=3.5, color=BORDER_COLOR)


def add_figure_header(fig: plt.Figure, title: str, subtitle: str) -> None:
    fig.text(0.035, 0.962, title, fontsize=14.2, fontweight="bold", color=TEXT_DARK, ha="left", va="top")
    fig.text(0.035, 0.912, subtitle, fontsize=9.3, color=TEXT_MUTED, ha="left", va="top")


def make_trackA_figure(sol: dict[str, Any], ds: dict[str, Any]) -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.4, 5.7), gridspec_kw={"width_ratios": [1.08, 1.0]})
    fig.subplots_adjust(left=0.065, right=0.975, top=0.78, bottom=0.13, wspace=0.27)

    add_figure_header(
        fig,
        "Figure 1. Full-Lifecycle Memory: Accuracy vs. Token Efficiency (Track A, 30 Cases)",
        "Pi Memory Arena v2.0.0  ·  Isolated sandboxes, built-in tools disabled  ·  Independent LLM Judge: gpt-6.2-astra",
    )

    # --- Panel A: Pareto Frontier on gpt-6.2-sol ---
    style_axes(ax1, "both")
    ax1.set_title("A. Pareto Frontier — Fact Hit vs. Lifecycle Tokens (gpt-6.2-sol)", fontsize=10.5, fontweight="bold", loc="left", pad=14)

    # Shaded "Ideal" top-left region (fits cleanly around pi-claude-memory without colliding with labels)
    ideal_rect = mpatches.FancyBboxPatch(
        (2.5, 86), 15.5, 22.0, boxstyle="round,pad=0.3,rounding_size=1.2",
        facecolor=IDEAL_FILL, edgecolor=IDEAL_EDGE, linewidth=1.0, linestyle="--", zorder=1
    )
    ax1.add_patch(ideal_rect)
    ax1.text(3.6, 106.8, "Ideal Region", fontsize=8.0, fontweight="bold", color="#047857", va="top", zorder=2)

    plugins_mem = [
        "pi-claude-memory",
        "npm:pi-total-recall@1.9.2",
        "npm:@amaster.ai/pi-memory@0.1.46",
        "npm:pi-memory@0.4.2",
        "npm:pi-hermes-memory@0.11.0",
    ]

    # Explicit data-coordinate label anchor positions (tx, ty, ha) for guaranteed zero overlap
    label_pos = {
        "pi-claude-memory": (27.5, 101.0, "left"),
        "npm:@amaster.ai/pi-memory@0.1.46": (36.5, 86.5, "left"),
        "npm:pi-total-recall@1.9.2": (30.0, 72.5, "left"),
        "npm:pi-memory@0.4.2": (27.0, 56.5, "left"),
        "npm:pi-hermes-memory@0.11.0": (57.5, 25.0, "center"),
    }

    for p in plugins_mem:
        s = find_suite(sol, p, "v2-lifecycle")
        x = (s["avgTotalContextTokens"] or s["avgContextTokens"]) / 1000.0
        y = s["factHitRate"] * 100.0
        is_hero = p == "pi-claude-memory"
        if is_hero:
            ax1.scatter(x, y, s=310, color=PALETTE[p], alpha=0.18, edgecolors="none", zorder=4)
        ax1.scatter(
            x, y,
            s=135 if is_hero else 90,
            color=PALETTE[p],
            marker=MARKERS[p],
            edgecolors="#FFFFFF",
            linewidths=1.6 if is_hero else 1.1,
            zorder=5 if is_hero else 4,
        )
        tx, ty, ha = label_pos[p]
        extra = "\n(9/33 >180s timeouts)" if p == "npm:pi-hermes-memory@0.11.0" else ""
        label = f"{SHORT_NAME[p]}\n{y:.1f}% · {x:.1f}k tok{extra}"
        ax1.annotate(
            label,
            xy=(x, y),
            xytext=(tx, ty),
            textcoords="data",
            ha=ha,
            va="center",
            fontsize=8.2 if is_hero else 7.9,
            fontweight="bold" if is_hero else "normal",
            color=PALETTE[p] if is_hero else TEXT_DARK,
            bbox=dict(
                boxstyle="round,pad=0.30",
                facecolor="#EFF6FF" if is_hero else "#FFFFFF",
                edgecolor=PALETTE[p] if is_hero else "#CBD5E1",
                lw=1.2 if is_hero else 0.75,
                alpha=0.96,
            ),
            arrowprops=dict(arrowstyle="-", color=PALETTE[p] if is_hero else BORDER_COLOR, lw=1.0 if is_hero else 0.85, shrinkA=4, shrinkB=6),
            zorder=6,
        )

    s_none = find_suite(sol, "none", "v2-lifecycle")
    xn = (s_none["avgTotalContextTokens"] or s_none["avgContextTokens"]) / 1000.0
    ax1.scatter(xn, 0.0, s=75, color=PALETTE["none"], marker="X", edgecolors="#FFFFFF", linewidths=0.9, zorder=4)
    ax1.annotate(
        f"none (baseline)\n0.0% · {xn:.1f}k tok",
        xy=(xn, 0.0), xytext=(10.0, 9.5), textcoords="data",
        fontsize=7.8, color=TEXT_MUTED, ha="left", va="center",
        arrowprops=dict(arrowstyle="-", color=BORDER_COLOR, lw=0.75, shrinkB=5),
    )

    ax1.set_xlim(0, 72)
    ax1.set_ylim(-6, 112)
    ax1.set_yticks([0, 20, 40, 60, 80, 100])
    ax1.set_xlabel("Avg. Total Lifecycle Context Tokens (Setup + Recall, k tokens ↓)", fontsize=9.3, fontweight="medium")
    ax1.set_ylabel("Fact Hit Rate (% ↑)", fontsize=9.3, fontweight="medium")
    ax1.xaxis.set_major_formatter(lambda v, _: f"{int(v)}k")
    ax1.yaxis.set_major_formatter(lambda v, _: f"{int(v)}%")

    # --- Panel B: Dual-Model Track A Accuracy & Token Cost ---
    style_axes(ax2, "x")
    ax2.set_title("B. Dual-Model Consistency (Hit % & Total Lifecycle Cost)", fontsize=10.5, fontweight="bold", loc="left", pad=28)

    order = [
        "pi-claude-memory",
        "npm:@amaster.ai/pi-memory@0.1.46",
        "npm:pi-total-recall@1.9.2",
        "npm:pi-memory@0.4.2",
        "npm:pi-hermes-memory@0.11.0",
    ]
    y_pos = np.arange(len(order))
    bar_h = 0.34

    sol_hits = [find_suite(sol, p, "v2-lifecycle")["factHitRate"] * 100.0 for p in order]
    ds_hits = [find_suite(ds, p, "v2-lifecycle")["factHitRate"] * 100.0 for p in order]
    sol_toks = [(find_suite(sol, p, "v2-lifecycle")["avgTotalContextTokens"] or 0) / 1000.0 for p in order]
    ds_toks = [(find_suite(ds, p, "v2-lifecycle")["avgTotalContextTokens"] or 0) / 1000.0 for p in order]

    bars_sol = ax2.barh(y_pos - bar_h / 2, sol_hits, height=bar_h, color="#2563EB", alpha=0.92, label="gpt-6.2-sol (strong)", zorder=3)
    bars_ds = ax2.barh(y_pos + bar_h / 2, ds_hits, height=bar_h, color="#93C5FD", alpha=0.90, hatch="///", edgecolor="#2563EB", linewidth=0.6, label="deepseek-flash (mid-tier)", zorder=3)

    ax2.axhspan(-0.48, 0.48, color="#EFF6FF", zorder=0)

    for i, (b1, b2) in enumerate(zip(bars_sol, bars_ds)):
        w1, w2 = b1.get_width(), b2.get_width()
        fw = "bold" if i == 0 else "normal"
        ax2.text(w1 + 1.5, b1.get_y() + b1.get_height() / 2, f"{w1:.1f}% ({sol_toks[i]:.1f}k)", va="center", ha="left", fontsize=8.0, fontweight=fw, color=TEXT_DARK)
        ax2.text(w2 + 1.5, b2.get_y() + b2.get_height() / 2, f"{w2:.1f}% ({ds_toks[i]:.1f}k)", va="center", ha="left", fontsize=8.0, fontweight=fw, color=TEXT_MUTED)

    ax2.set_yticks(y_pos)
    ax2.set_yticklabels([SHORT_NAME[p] for p in order], fontsize=9.0)
    ax2.get_yticklabels()[0].set_fontweight("bold")
    ax2.get_yticklabels()[0].set_color("#1D4ED8")
    ax2.invert_yaxis()
    ax2.set_xlim(0, 134)
    ax2.set_xlabel("Fact Hit Rate (% ↑)   [label: Hit % (Total k tokens ↓)]", fontsize=9.3, fontweight="medium")
    ax2.xaxis.set_major_formatter(lambda v, _: f"{int(v)}%" if v <= 100 else "")
    ax2.set_xticks([0, 20, 40, 60, 80, 100])
    # Place legend cleanly ABOVE the bars so it never overlaps any bar label
    ax2.legend(loc="lower left", bbox_to_anchor=(0.0, 1.005), ncol=2, frameon=False, fontsize=8.4, handletextpad=0.5, columnspacing=1.4)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out_path = OUT_DIR / "benchmark-trackA-lifecycle.png"
    fig.savefig(out_path, dpi=240)
    plt.close(fig)
    print(f"Wrote {out_path} ({out_path.stat().st_size:,} bytes)")


def make_idle_tax_figure(sol: dict[str, Any], ds: dict[str, Any]) -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.4, 5.1), sharey=True)
    fig.subplots_adjust(left=0.07, right=0.975, top=0.79, bottom=0.17, wspace=0.15)

    add_figure_header(
        fig,
        "Figure 2. Idle Prompt Tax Scaling Curve (0 → 10 → 30 Stored Memories)",
        "Fixed context tokens injected on an unrelated one-line JS prompt  ·  Lower & flatter = less everyday token waste",
    )

    tiers = [0, 10, 30]
    plugins_order = [
        "pi-claude-memory",
        "npm:pi-memory@0.4.2",
        "npm:pi-hermes-memory@0.11.0",
        "npm:@amaster.ai/pi-memory@0.1.46",
        "npm:pi-total-recall@1.9.2",
        "none",
    ]

    panels = [
        (ax1, sol, "A. gpt-6.2-sol (Strong Model)", {
            "npm:pi-hermes-memory@0.11.0": (0, 6),
            "npm:pi-memory@0.4.2": (0, 8),
            "npm:@amaster.ai/pi-memory@0.1.46": (0, -6),
            "pi-claude-memory": (0, 11),
            "npm:pi-total-recall@1.9.2": (0, -13),
            "none": (0, 4),
        }),
        (ax2, ds, "B. deepseek-flash (Mid-Tier Model)", {
            "npm:pi-hermes-memory@0.11.0": (0, 6),
            "npm:pi-memory@0.4.2": (0, 6),
            "npm:@amaster.ai/pi-memory@0.1.46": (0, 5),
            "pi-claude-memory": (0, 12),
            "npm:pi-total-recall@1.9.2": (0, -13),
            "none": (0, 4),
        }),
    ]

    for ax, rep, title, dy_map in panels:
        style_axes(ax, "y")
        ax.set_title(title, fontsize=10.5, fontweight="bold", loc="left", pad=10)
        for p in plugins_order:
            s = find_suite(rep, p, "idle-tax")
            tax = s["idlePromptTokens"]
            ys = [tax["0"], tax["10"], tax["30"]]
            is_hero = p == "pi-claude-memory"
            is_none = p == "none"
            ls = "--" if is_none else ("-" if is_hero or p == "npm:pi-memory@0.4.2" else "-.")
            lw = 3.0 if is_hero else (2.2 if p == "npm:pi-memory@0.4.2" else 1.7)
            ms = 8.0 if is_hero else 6.0
            ax.plot(
                tiers, ys,
                color=PALETTE[p],
                linestyle=ls,
                linewidth=lw,
                marker=MARKERS[p],
                markersize=ms,
                markeredgecolor="#FFFFFF",
                markeredgewidth=1.0,
                zorder=5 if is_hero else 3,
            )
            delta = ys[2] - ys[0]
            sign = "+" if delta >= 0 else "−"
            delta_str = f"({sign}{abs(delta):,.0f})"
            if p == "npm:@amaster.ai/pi-memory@0.1.46" and rep is ds:
                delta_str = "(0.67 reads/q*)"
            dx_pt, dy_pt = dy_map[p]
            ax.annotate(
                f"{SHORT_NAME[p]}: {ys[2]:,.0f} {delta_str}",
                xy=(30, ys[2]),
                xytext=(8 + dx_pt, dy_pt),
                textcoords="offset points",
                va="center",
                ha="left",
                fontsize=8.1 if is_hero else 7.7,
                fontweight="bold" if is_hero else "normal",
                color=PALETTE[p] if is_hero else (TEXT_MUTED if is_none else TEXT_DARK),
                zorder=6,
            )

        ax.set_xticks(tiers)
        ax.set_xticklabels(["0 memories", "10 memories", "30 memories"], fontsize=9.2)
        ax.set_xlim(-2, 50)
        ax.set_ylim(0, 6400)
        ax.set_xlabel("Stored Project Memories", fontsize=9.3, fontweight="medium")
        ax.yaxis.set_major_formatter(lambda v, _: f"{int(v):,}")

    ax1.set_ylabel("Prompt Context Tokens (↓ lower is better)", fontsize=9.3, fontweight="medium")
    fig.text(
        0.035, 0.03,
        "*On deepseek-flash, @amaster/pi-memory triggered unsolicited memory reads at 0 memories (0.67 reads/q avg); all other plugins stayed at 0.00 reads/q across both models.",
        fontsize=8.0, color=TEXT_MUTED, ha="left", va="bottom",
    )

    out_path = OUT_DIR / "benchmark-idle-tax.png"
    fig.savefig(out_path, dpi=240)
    plt.close(fig)
    print(f"Wrote {out_path} ({out_path.stat().st_size:,} bytes)")


def make_longmemeval_figure(sol: dict[str, Any], ds: dict[str, Any]) -> None:
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13.4, 5.7), gridspec_kw={"width_ratios": [1.08, 1.0]})
    fig.subplots_adjust(left=0.065, right=0.975, top=0.77, bottom=0.14, wspace=0.29)

    add_figure_header(
        fig,
        "Figure 3. Cold-History Session Recall: Official LongMemEval-S (50 Stratified Questions)",
        "10 questions per official category  ·  Zero warm-up turns  ·  Scored by independent Judge (gpt-6.2-astra)",
    )

    # --- Panel A: Dual-Model Judge Pass vs Context Tokens ---
    style_axes(ax1, "both")
    ax1.set_title("A. Judge Pass Rate vs. Context Tokens (Both Models)", fontsize=10.5, fontweight="bold", loc="left", pad=14)

    ideal_rect = mpatches.FancyBboxPatch(
        (2.0, 74.5), 17.2, 26.0, boxstyle="round,pad=0.3,rounding_size=1.2",
        facecolor=IDEAL_FILL, edgecolor=IDEAL_EDGE, linewidth=1.0, linestyle="--", zorder=1
    )
    ax1.add_patch(ideal_rect)
    ax1.text(3.0, 75.8, "Ideal Region", fontsize=8.0, fontweight="bold", color="#047857", va="bottom", zorder=2)

    trackb_plugins = ["pi-claude-memory", "npm:pi-hermes-memory@0.11.0", "npm:pi-total-recall@1.9.2", "none"]

    # Efficiency comparison arrow between pi-claude-memory and pi-hermes-memory on gpt-6.2-sol
    pcm_sol = find_suite(sol, "pi-claude-memory", "longmemeval")
    herm_sol = find_suite(sol, "npm:pi-hermes-memory@0.11.0", "longmemeval")
    tok_ratio = herm_sol["avgContextTokens"] / pcm_sol["avgContextTokens"]
    read_ratio = herm_sol["avgReadCalls"] / pcm_sol["avgReadCalls"]
    lat_ratio = herm_sol["p50LatencyMs"] / pcm_sol["p50LatencyMs"]
    ax1.annotate(
        "",
        xy=(pcm_sol["avgContextTokens"] / 1000.0 + 1.3, pcm_sol["judgePassRate"] * 100.0),
        xytext=(herm_sol["avgContextTokens"] / 1000.0 - 1.5, herm_sol["judgePassRate"] * 100.0),
        arrowprops=dict(arrowstyle="<->", color="#2563EB", lw=1.4, ls="--"),
        zorder=3,
    )
    ax1.text(
        29.0, 93.0,
        f"{tok_ratio:.1f}× fewer tokens · {read_ratio:.1f}× fewer reads · {lat_ratio:.1f}× faster",
        ha="center", va="bottom", fontsize=7.9, fontweight="bold", color="#1D4ED8",
        bbox=dict(boxstyle="round,pad=0.25", facecolor="#EFF6FF", edgecolor="#BFDBFE", lw=0.8),
        zorder=5,
    )

    for p in trackb_plugins:
        s1 = find_suite(sol, p, "longmemeval")
        s2 = find_suite(ds, p, "longmemeval")
        x1, y1 = s1["avgContextTokens"] / 1000.0, s1["judgePassRate"] * 100.0
        x2, y2 = s2["avgContextTokens"] / 1000.0, s2["judgePassRate"] * 100.0
        is_hero = p == "pi-claude-memory"

        if is_hero:
            ax1.scatter(x1, y1, s=310, color=PALETTE[p], alpha=0.18, edgecolors="none", zorder=4)
        ax1.scatter(x1, y1, s=135 if is_hero else 88, color=PALETTE[p], marker="o", edgecolors="#FFFFFF", linewidths=1.4, zorder=5 if is_hero else 4)
        ax1.scatter(x2, y2, s=85 if is_hero else 68, facecolor="#FFFFFF", edgecolor=PALETTE[p], marker="s", linewidths=2.0, zorder=5 if is_hero else 4)

    # Explicit non-overlapping data-coordinate labels for every point
    pcm_s = find_suite(sol, "pi-claude-memory", "longmemeval")
    pcm_d = find_suite(ds, "pi-claude-memory", "longmemeval")
    hrm_s = find_suite(sol, "npm:pi-hermes-memory@0.11.0", "longmemeval")
    hrm_d = find_suite(ds, "npm:pi-hermes-memory@0.11.0", "longmemeval")
    tr_s = find_suite(sol, "npm:pi-total-recall@1.9.2", "longmemeval")
    none_d = find_suite(ds, "none", "longmemeval")

    ax1.annotate(
        f"pi-atlas-memory (sol)\n{pcm_s['judgePassRate']*100:.1f}% · {pcm_s['avgContextTokens']/1000:.1f}k tok · {pcm_s['avgReadCalls']:.1f} r/q",
        xy=(pcm_s["avgContextTokens"] / 1000, pcm_s["judgePassRate"] * 100),
        xytext=(2.5, 108.0), textcoords="data", ha="left", va="center",
        fontsize=8.0, fontweight="bold", color=PALETTE["pi-claude-memory"],
        bbox=dict(boxstyle="round,pad=0.28", facecolor="#EFF6FF", edgecolor=PALETTE["pi-claude-memory"], lw=1.1, alpha=0.96),
        arrowprops=dict(arrowstyle="-", color=PALETTE["pi-claude-memory"], lw=0.9, shrinkB=6),
        zorder=6,
    )
    ax1.annotate(
        f"pi-hermes-memory (sol)\n{hrm_s['judgePassRate']*100:.1f}% · {hrm_s['avgContextTokens']/1000:.1f}k tok · {hrm_s['avgReadCalls']:.1f} r/q",
        xy=(hrm_s["avgContextTokens"] / 1000, hrm_s["judgePassRate"] * 100),
        xytext=(48.0, 107.5), textcoords="data", ha="center", va="center",
        fontsize=7.8, color=TEXT_DARK,
        bbox=dict(boxstyle="round,pad=0.26", facecolor="#FFFFFF", edgecolor="#CBD5E1", lw=0.75, alpha=0.96),
        arrowprops=dict(arrowstyle="-", color=BORDER_COLOR, lw=0.8, shrinkB=5),
        zorder=6,
    )
    ax1.annotate(
        f"pi-atlas-memory (ds)\n{pcm_d['judgePassRate']*100:.1f}% · {pcm_d['avgContextTokens']/1000:.1f}k tok · {pcm_d['avgReadCalls']:.1f} r/q",
        xy=(pcm_d["avgContextTokens"] / 1000, pcm_d["judgePassRate"] * 100),
        xytext=(21.0, 61.0), textcoords="data", ha="left", va="center",
        fontsize=7.8, fontweight="bold", color=PALETTE["pi-claude-memory"],
        bbox=dict(boxstyle="round,pad=0.25", facecolor="#EFF6FF", edgecolor=PALETTE["pi-claude-memory"], lw=0.9, alpha=0.95),
        arrowprops=dict(arrowstyle="-", color=PALETTE["pi-claude-memory"], lw=0.85, shrinkB=5),
        zorder=6,
    )
    ax1.annotate(
        f"pi-hermes-memory (ds)\n{hrm_d['judgePassRate']*100:.1f}% · {hrm_d['avgContextTokens']/1000:.1f}k tok",
        xy=(hrm_d["avgContextTokens"] / 1000, hrm_d["judgePassRate"] * 100),
        xytext=(54.0, 56.0), textcoords="data", ha="center", va="center",
        fontsize=7.7, color=TEXT_MUTED,
        arrowprops=dict(arrowstyle="-", color=BORDER_COLOR, lw=0.8, shrinkB=5),
        zorder=6,
    )
    ax1.annotate(
        "pi-total-recall*\n20.0% (sol: 10.1k / ds: 7.9k)",
        xy=(tr_s["avgContextTokens"] / 1000, tr_s["judgePassRate"] * 100),
        xytext=(16.5, 31.0), textcoords="data", ha="left", va="center",
        fontsize=7.7, color=TEXT_DARK,
        arrowprops=dict(arrowstyle="-", color=BORDER_COLOR, lw=0.75, shrinkB=5),
        zorder=6,
    )
    ax1.annotate(
        "none baseline: 20.0% (sol) / 8.0% (ds)",
        xy=(none_d["avgContextTokens"] / 1000, none_d["judgePassRate"] * 100),
        xytext=(6.0, 6.0), textcoords="data", ha="left", va="center",
        fontsize=7.7, color=TEXT_MUTED,
        arrowprops=dict(arrowstyle="-", color=BORDER_COLOR, lw=0.75, shrinkB=5),
        zorder=6,
    )

    legend_handles = [
        Line2D([0], [0], marker="o", color="w", markerfacecolor=TEXT_DARK, markersize=7.5, label="gpt-6.2-sol (strong)"),
        Line2D([0], [0], marker="s", color="w", markerfacecolor="#FFFFFF", markeredgecolor=TEXT_DARK, markeredgewidth=1.8, markersize=7.0, label="deepseek-flash (mid-tier)"),
    ]
    ax1.legend(handles=legend_handles, loc="lower right", frameon=True, facecolor="#FFFFFF", edgecolor=GRID_COLOR, fontsize=8.0)
    ax1.set_xlim(-2, 65)
    ax1.set_ylim(-2, 116)
    ax1.set_yticks([0, 20, 40, 60, 80, 100])
    ax1.set_xlabel("Avg. Context Tokens per Question (k tokens ↓)", fontsize=9.3, fontweight="medium")
    ax1.set_ylabel("Independent Judge Pass Rate (% ↑)", fontsize=9.3, fontweight="medium")
    ax1.xaxis.set_major_formatter(lambda v, _: f"{int(v)}k")
    ax1.yaxis.set_major_formatter(lambda v, _: f"{int(v)}%")

    # --- Panel B: 5-Category Breakdown on gpt-6.2-sol ---
    style_axes(ax2, "x")
    ax2.set_title("B. 5-Category Breakdown on gpt-6.2-sol (10q / Category)", fontsize=10.5, fontweight="bold", loc="left", pad=30)

    cat_map = {c["id"]: c["category"] for c in sol["cases"]}
    categories = [
        ("information-extraction", "Info Extraction"),
        ("abstention", "Abstention"),
        ("knowledge-update", "Knowledge Update"),
        ("temporal-reasoning", "Temporal Reasoning"),
        ("multi-session", "Multi-Session"),
    ]

    def cat_scores(plugin: str) -> list[float]:
        rows = [t for t in sol["traces"] if t["plugin"] == plugin]
        out = []
        for cat_key, _ in categories:
            sub = [t for t in rows if cat_map.get(t["caseId"]) == cat_key and t.get("checks", {}).get("judge", {}).get("passed") is not None]
            passed = sum(1 for t in sub if t["checks"]["judge"]["passed"])
            out.append((passed / len(sub) * 100.0) if sub else 0.0)
        return out

    pcm_cats = cat_scores("pi-claude-memory")
    herm_cats = cat_scores("npm:pi-hermes-memory@0.11.0")
    none_cats = cat_scores("none")

    y_pos = np.arange(len(categories))
    bh = 0.25
    b1 = ax2.barh(y_pos - bh, pcm_cats, height=bh, color=PALETTE["pi-claude-memory"], label=f"pi-atlas-memory ({pcm_s['judgePassRate']*100:.1f}%)", zorder=3)
    b2 = ax2.barh(y_pos, herm_cats, height=bh, color=PALETTE["npm:pi-hermes-memory@0.11.0"], alpha=0.82, label=f"pi-hermes-memory ({hrm_s['judgePassRate']*100:.1f}%)", zorder=3)
    b3 = ax2.barh(y_pos + bh, none_cats, height=bh, color=PALETTE["none"], alpha=0.75, label=f"none ({find_suite(sol, 'none', 'longmemeval')['judgePassRate']*100:.1f}%)", zorder=3)

    for bars, col, fw in [(b1, "#1D4ED8", "bold"), (b2, TEXT_MUTED, "normal")]:
        for bar in bars:
            w = bar.get_width()
            ax2.text(w + 1.6, bar.get_y() + bar.get_height() / 2, f"{w:.0f}%", va="center", ha="left", fontsize=8.0, fontweight=fw, color=col)
    for bar in b3:
        w = bar.get_width()
        if w > 0:
            ax2.text(w + 1.6, bar.get_y() + bar.get_height() / 2, f"{w:.0f}%", va="center", ha="left", fontsize=7.8, color=TEXT_MUTED)

    ax2.set_yticks(y_pos)
    ax2.set_yticklabels([label for _, label in categories], fontsize=9.1)
    ax2.invert_yaxis()
    ax2.set_xlim(0, 118)
    ax2.set_xticks([0, 20, 40, 60, 80, 100])
    ax2.xaxis.set_major_formatter(lambda v, _: f"{int(v)}%")
    ax2.set_xlabel("Judge Pass Rate (% ↑)", fontsize=9.3, fontweight="medium")
    # Clean horizontal legend above Panel B bars so Multi-Session 60% labels are 100% unobstructed
    ax2.legend(loc="lower left", bbox_to_anchor=(-0.02, 1.005), ncol=3, frameon=False, fontsize=7.8, handletextpad=0.4, columnspacing=0.9)

    fig.text(
        0.035, 0.025,
        "*pi-total-recall bundles pi-session-search, which does not auto-index cold pre-seeded JSONL transcripts (passed 10/10 abstentions). Write-only plugins (pi-memory, @amaster/pi-memory) are N/A on Track B.",
        fontsize=7.9, color=TEXT_MUTED, ha="left", va="bottom",
    )

    out_path = OUT_DIR / "benchmark-longmemeval.png"
    fig.savefig(out_path, dpi=240)
    plt.close(fig)
    print(f"Wrote {out_path} ({out_path.stat().st_size:,} bytes)")


def main() -> None:
    configure_style()
    trackA_sol = overlay_plugin_suite(
        overlay_plugin_suite(load_latest_report("v2-trackA-sol"), "verify-fix-trackA-sol", "v2-lifecycle"),
        "verify-fix-idle-sol", "idle-tax",
    )
    trackA_ds = overlay_plugin_suite(
        overlay_plugin_suite(load_latest_report("v2-trackA-ds"), "verify-fix-trackA-ds", "v2-lifecycle"),
        "verify-fix-idle-ds", "idle-tax",
    )
    trackB_sol = overlay_plugin_suite(load_latest_report("v2-trackB-sol"), "verify-fix-trackB-sol", "longmemeval")
    trackB_ds = overlay_plugin_suite(load_latest_report("v2-trackB-ds"), "verify-fix-trackB-ds", "longmemeval")

    make_trackA_figure(trackA_sol, trackA_ds)
    make_idle_tax_figure(trackA_sol, trackA_ds)
    make_longmemeval_figure(trackB_sol, trackB_ds)


if __name__ == "__main__":
    main()
