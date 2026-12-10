#!/usr/bin/env python3
"""Build an ultra-minimal static GitHub Pages command-palette downloader."""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import html
import json
import os
from pathlib import Path
import re
import shutil
import sys
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

KST = timezone(timedelta(hours=9))
SEMVER_TAG_RE = re.compile(r"^v\d+")

FAVICON_DATA_URI = (
    "data:image/svg+xml,"
    "%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E"
    "%3Crect width='32' height='32' rx='8' fill='%23111827'/%3E"
    "%3Cpath d='M16 9v10m-4-4 4 4 4-4M10 23h12' fill='none' "
    "stroke='%23FFFFFF' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E"
    "%3C/svg%3E"
)


def api_get(url: str, token: str | None) -> Any:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "Projects-Download-Hub-Builder",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"

    req = Request(url, headers=headers)
    try:
        with urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"GitHub API HTTP {exc.code} for {url}: {body}") from exc
    except URLError as exc:
        raise RuntimeError(f"GitHub API request failed for {url}: {exc}") from exc


def parse_iso(value: str | None) -> datetime:
    if not value:
        return datetime.min.replace(tzinfo=timezone.utc)
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def format_size(num_bytes: int) -> str:
    if num_bytes < 1024:
        return f"{num_bytes} B"
    if num_bytes < 1024 * 1024:
        return f"{num_bytes / 1024:.1f} KB"
    if num_bytes < 1024 * 1024 * 1024:
        return f"{num_bytes / (1024 * 1024):.1f} MB"
    return f"{num_bytes / (1024 * 1024 * 1024):.2f} GB"


def select_latest_release(releases: list[dict[str, Any]]) -> dict[str, Any] | None:
    valid = [
        rel
        for rel in releases
        if not rel.get("draft") and not rel.get("prerelease") and rel.get("assets")
    ]
    if not valid:
        return None
    semver = [rel for rel in valid if SEMVER_TAG_RE.match(str(rel.get("tag_name") or ""))]
    pool = semver if semver else valid
    pool.sort(
        key=lambda rel: parse_iso(rel.get("published_at") or rel.get("created_at")),
        reverse=True,
    )
    return pool[0]


def normalize_release(rel: dict[str, Any] | None) -> dict[str, Any] | None:
    if not rel:
        return None
    assets = []
    for a in rel.get("assets") or []:
        url = str(a.get("browser_download_url") or "")
        if not url.startswith("https://"):
            continue
        size = int(a.get("size") or 0)
        assets.append(
            {
                "name": str(a.get("name") or ""),
                "size": size,
                "size_label": format_size(size),
                "url": url,
            }
        )
    if not assets:
        return None
    assets.sort(
        key=lambda item: (
            0 if "-full-" in item["name"].lower() else 1,
            -item["size"],
            item["name"].lower(),
        )
    )
    return {
        "tag": str(rel.get("tag_name") or ""),
        "assets": assets,
    }


def fetch_public_catalog(owner: str, token: str | None) -> dict[str, Any]:
    raw_repos = api_get(
        f"https://api.github.com/users/{quote(owner)}/repos?per_page=100&sort=pushed&type=owner",
        token,
    )
    if not isinstance(raw_repos, list):
        raise RuntimeError(f"Unexpected repos payload: {type(raw_repos).__name__}")

    self_pages = f"{owner}.github.io".lower()
    repos: list[dict[str, Any]] = []

    for r in raw_repos:
        if r.get("private") or r.get("archived"):
            continue
        name = str(r.get("name") or "")
        if not name or name.lower() == self_pages:
            continue

        default_branch = str(r.get("default_branch") or "main")
        releases = api_get(
            f"https://api.github.com/repos/{quote(owner)}/{quote(name)}/releases?per_page=15",
            token,
        )
        latest = select_latest_release(releases if isinstance(releases, list) else [])

        repos.append(
            {
                "owner": owner,
                "name": name,
                "private": False,
                "default_branch": default_branch,
                "pushed_at": str(r.get("pushed_at") or ""),
                "source_zip_url": (
                    f"https://github.com/{quote(owner)}/{quote(name)}"
                    f"/archive/refs/heads/{quote(default_branch, safe='')}.zip"
                ),
                "release": normalize_release(latest),
            }
        )

    repos.sort(key=lambda item: parse_iso(item.get("pushed_at")), reverse=True)
    return {
        "owner": owner,
        "built_at": datetime.now(KST).strftime("%Y-%m-%d %H:%M KST"),
        "repos": repos,
    }


def format_pushed_at(value: str | None) -> tuple[str, str]:
    if not value:
        return "", ""
    dt = parse_iso(value)
    if dt == datetime.min.replace(tzinfo=timezone.utc):
        return "", ""
    kst = dt.astimezone(KST)
    now = datetime.now(KST)
    full = kst.strftime("%Y-%m-%d %H:%M")
    short = kst.strftime("%m-%d") if kst.year == now.year else kst.strftime("%Y-%m")
    return short, full


def render_static_fallback_rows(catalog: dict[str, Any]) -> str:
    """Pre-render static 1-line rows directly into HTML so downloads work even without JS."""
    rows: list[str] = []
    for repo in catalog.get("repos") or []:
        name = html.escape(repo["name"])
        rel = repo.get("release")
        tag_html = f'<span class="row-tag">{html.escape(rel["tag"])}</span>' if rel else ""
        pushed_short, pushed_full = format_pushed_at(repo.get("pushed_at"))
        time_html = (
            f'<time class="row-time" datetime="{html.escape(repo.get("pushed_at") or "", quote=True)}" '
            f'title="최근 업데이트 {html.escape(pushed_full, quote=True)}">{html.escape(pushed_short)}</time>'
            if pushed_short
            else ""
        )

        if rel and rel.get("assets"):
            first = rel["assets"][0]
            btn_html = (
                f'<a class="act-btn act-btn--primary" href="{html.escape(first["url"], quote=True)}" download>'
                f'<span>받기</span></a>'
            )
            size_html = f'<span class="row-size">{html.escape(first["size_label"])}</span>'
        else:
            btn_html = (
                f'<a class="act-btn" href="{html.escape(repo["source_zip_url"], quote=True)}" download>'
                f"<span>ZIP</span></a>"
            )
            size_html = ""

        rows.append(
            f'        <li class="row"><div class="row-line">'
            f'<div class="row-id"><span class="row-name">{name}</span>{tag_html}{time_html}</div>'
            f'<div class="row-end">{size_html}{btn_html}</div>'
            f"</div></li>"
        )
    return "\n".join(rows)


def render_html(catalog: dict[str, Any]) -> str:
    owner = html.escape(catalog["owner"])
    catalog_json = json.dumps(catalog, ensure_ascii=False).replace("</", "<\\/")
    fallback_rows = render_static_fallback_rows(catalog)

    return f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Downloads — {owner}</title>
  <meta name="description" content="{owner} GitHub 프로젝트 다운로드">
  <link rel="icon" href="{FAVICON_DATA_URI}">
  <script>
    (function () {{
      try {{
        var saved = localStorage.getItem("hub_theme");
        if (saved === "light" || saved === "dark") {{
          document.documentElement.setAttribute("data-theme", saved);
        }}
      }} catch (_) {{}}
    }})();
  </script>
  <style>
    @font-face {{
      font-family: "Pretendard";
      src: url("fonts/Pretendard-Regular.subset.woff2") format("woff2");
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }}
    @font-face {{
      font-family: "Pretendard";
      src: url("fonts/Pretendard-Medium.subset.woff2") format("woff2");
      font-weight: 500;
      font-style: normal;
      font-display: swap;
    }}
    @font-face {{
      font-family: "Pretendard";
      src: url("fonts/Pretendard-Bold.subset.woff2") format("woff2");
      font-weight: 700;
      font-style: normal;
      font-display: swap;
    }}
    @font-face {{
      font-family: "JetBrains Mono";
      src: url("fonts/JetBrainsMono-Regular.woff2") format("woff2");
      font-weight: 400;
      font-style: normal;
      font-display: swap;
    }}
    @font-face {{
      font-family: "JetBrains Mono";
      src: url("fonts/JetBrainsMono-Medium.woff2") format("woff2");
      font-weight: 500;
      font-style: normal;
      font-display: swap;
    }}

    :root {{
      color-scheme: light;
      --bg-stage: #F2F4F7;
      --bg-panel: #FFFFFF;
      --bg-sub: #F8FAFC;
      --bg-hover: #F1F5F9;
      --bg-active: #EDF2F7;
      --hairline: rgba(15, 23, 42, 0.08);
      --hairline-strong: rgba(15, 23, 42, 0.16);
      --panel-shadow: 0 1px 2px rgba(15, 23, 42, 0.06), 0 18px 44px -16px rgba(15, 23, 42, 0.12);
      --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.9);
      --ink-1: #0F172A;
      --ink-2: #475569;
      --ink-3: #7C8798;
      --accent: #2563EB;
      --accent-hover: #1D4ED8;
      --cta-bg: #0F172A;
      --cta-hover: #1E293B;
      --cta-ink: #FFFFFF;
      --ok: #16A34A;
      --warn: #D97706;
      --err: #DC2626;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --font-sans: "Pretendard", "Malgun Gothic", "Apple SD Gothic Neo", "Segoe UI", sans-serif;
      --font-mono: "JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace;
    }}

    @media (prefers-color-scheme: dark) {{
      :root:not([data-theme="light"]) {{
        color-scheme: dark;
        --bg-stage: #0B0D12;
        --bg-panel: #12151D;
        --bg-sub: #0E1118;
        --bg-hover: #171B25;
        --bg-active: #1B212E;
        --hairline: rgba(241, 245, 249, 0.075);
        --hairline-strong: rgba(241, 245, 249, 0.16);
        --panel-shadow: 0 24px 64px -20px rgba(0, 0, 0, 0.65);
        --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.07);
        --ink-1: #F1F5F9;
        --ink-2: #94A3B8;
        --ink-3: #64748B;
        --accent: #3B82F6;
        --accent-hover: #60A5FA;
        --cta-bg: #F1F5F9;
        --cta-hover: #FFFFFF;
        --cta-ink: #0B0D12;
        --ok: #4CC38A;
        --warn: #F5B942;
        --err: #E5484D;
      }}
    }}

    :root[data-theme="dark"] {{
      color-scheme: dark;
      --bg-stage: #0B0D12;
      --bg-panel: #12151D;
      --bg-sub: #0E1118;
      --bg-hover: #171B25;
      --bg-active: #1B212E;
      --hairline: rgba(241, 245, 249, 0.075);
      --hairline-strong: rgba(241, 245, 249, 0.16);
      --panel-shadow: 0 24px 64px -20px rgba(0, 0, 0, 0.65);
      --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.07);
      --ink-1: #F1F5F9;
      --ink-2: #94A3B8;
      --ink-3: #64748B;
      --accent: #3B82F6;
      --accent-hover: #60A5FA;
      --cta-bg: #F1F5F9;
      --cta-hover: #FFFFFF;
      --cta-ink: #0B0D12;
      --ok: #4CC38A;
      --warn: #F5B942;
      --err: #E5484D;
    }}

    *, *::before, *::after {{
      box-sizing: border-box;
    }}

    html, body {{
      margin: 0;
      padding: 0;
      min-height: 100%;
    }}

    body {{
      background: var(--bg-stage);
      color: var(--ink-1);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      word-break: keep-all;
      overflow-wrap: anywhere;
      -webkit-font-smoothing: antialiased;
      font-feature-settings: "tnum" 1;
      padding: 10vh 16px 64px;
    }}

    .stage {{
      width: 100%;
      max-width: 640px;
      margin: 0 auto;
      animation: stageIn 280ms var(--ease) both;
    }}

    @keyframes stageIn {{
      from {{
        opacity: 0;
        transform: translateY(8px);
      }}
      to {{
        opacity: 1;
        transform: translateY(0);
      }}
    }}

    /* --- Quiet Top Bar above Palette --- */
    .topbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 0 4px 12px;
    }}

    .title-group {{
      display: inline-flex;
      align-items: baseline;
      gap: 8px;
      min-width: 0;
    }}

    .site-title {{
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      letter-spacing: -0.01em;
      color: var(--ink-1);
    }}

    .site-owner {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-3);
    }}

    .top-controls {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }}

    .icon-btn {{
      position: relative;
      height: 32px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--bg-panel);
      color: var(--ink-2);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      transition: background-color 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease);
    }}

    .icon-btn--square {{
      width: 32px;
      padding: 0;
    }}

    .icon-btn:hover {{
      background: var(--bg-hover);
      border-color: var(--hairline-strong);
      color: var(--ink-1);
    }}

    .icon-btn.is-live {{
      border-color: var(--hairline-strong);
      color: var(--ink-1);
    }}

    .dot {{
      width: 6px;
      height: 6px;
      border-radius: 50%;
      flex-shrink: 0;
    }}

    .dot--ok {{
      background: var(--ok);
    }}

    .dot--warn {{
      background: var(--warn);
    }}

    /* --- The Command Palette Surface --- */
    .palette {{
      background: var(--bg-panel);
      border: 1px solid var(--hairline-strong);
      border-radius: 14px;
      box-shadow: var(--top-edge), var(--panel-shadow);
      overflow: hidden;
    }}

    /* Search Bar */
    .search-bar {{
      position: relative;
      display: flex;
      align-items: center;
      height: 52px;
      padding: 0 16px;
      border-bottom: 1px solid var(--hairline);
    }}

    .search-icon {{
      color: var(--ink-3);
      flex-shrink: 0;
      margin-right: 12px;
    }}

    .search-input {{
      flex: 1;
      height: 100%;
      border: 0;
      background: transparent;
      color: var(--ink-1);
      font-family: inherit;
      font-size: 15px;
      font-weight: 400;
      outline: none;
      min-width: 0;
    }}

    .search-input::placeholder {{
      color: var(--ink-3);
    }}

    .search-count {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-3);
      margin-left: 12px;
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }}

    /* Slim 1-line PAT Drawer */
    .pat-bar {{
      padding: 12px 16px;
      background: var(--bg-sub);
      border-bottom: 1px solid var(--hairline);
    }}

    .pat-row {{
      display: flex;
      align-items: center;
      gap: 8px;
    }}

    .pat-input {{
      flex: 1;
      height: 32px;
      padding: 0 10px;
      border-radius: 8px;
      border: 1px solid var(--hairline-strong);
      background: var(--bg-panel);
      color: var(--ink-1);
      font-family: var(--font-mono);
      font-size: 12px;
      min-width: 0;
    }}

    .pat-input:focus {{
      outline: 2px solid var(--accent);
      outline-offset: 1px;
      border-color: var(--accent);
    }}

    .pat-sub {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-top: 8px;
      font-size: 12px;
      color: var(--ink-3);
      flex-wrap: wrap;
    }}

    .pat-check {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      user-select: none;
    }}

    .pat-check input {{
      margin: 0;
      accent-color: var(--accent);
    }}

    .pat-err {{
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--err);
    }}

    /* --- 1-Line Project Rows --- */
    .list {{
      list-style: none;
      margin: 0;
      padding: 0;
    }}

    .row {{
      position: relative;
      border-bottom: 1px solid var(--hairline);
    }}

    .row:last-child {{
      border-bottom: 0;
    }}

    .row-line {{
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      height: 52px;
      padding: 0 16px 0 20px;
      transition: background-color 120ms var(--ease);
    }}

    .row-line::before {{
      content: "";
      position: absolute;
      left: 0;
      top: 10px;
      bottom: 10px;
      width: 2px;
      border-radius: 0 2px 2px 0;
      background: transparent;
      transition: background-color 120ms var(--ease);
    }}

    .row:hover > .row-line {{
      background: var(--bg-hover);
    }}

    .row.is-selected > .row-line {{
      background: var(--bg-active);
    }}

    .row.is-selected > .row-line::before {{
      background: var(--accent);
    }}

    .row-id {{
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1;
    }}

    .row-name {{
      font-size: 14px;
      font-weight: 500;
      color: var(--ink-1);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }}

    .row-tag {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-2);
      font-variant-numeric: tabular-nums;
      flex-shrink: 0;
    }}

    .row-time {{
      font-size: 12px;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      flex-shrink: 0;
    }}

    .row-tag + .row-time::before {{
      content: "·";
      margin-right: 8px;
      opacity: 0.6;
    }}

    .row-lock {{
      color: var(--warn);
      flex-shrink: 0;
    }}

    .row-end {{
      display: inline-flex;
      align-items: center;
      gap: 12px;
      flex-shrink: 0;
    }}

    .row-size {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-3);
      font-variant-numeric: tabular-nums;
      text-align: right;
    }}

    /* Single unified action button per row */
    .act-btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 32px;
      min-width: 82px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--hairline-strong);
      background: transparent;
      color: var(--ink-1);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 120ms var(--ease), border-color 120ms var(--ease), color 120ms var(--ease), transform 100ms var(--ease);
    }}

    .act-btn:hover:not(:disabled) {{
      background: var(--bg-active);
    }}

    .act-btn:active:not(:disabled) {{
      transform: scale(0.98);
    }}

    .act-btn--primary {{
      background: var(--cta-bg);
      border-color: var(--cta-bg);
      color: var(--cta-ink);
    }}

    .act-btn--primary:hover:not(:disabled) {{
      background: var(--cta-hover);
      border-color: var(--cta-hover);
    }}

    .act-btn--busy {{
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
      border-color: var(--accent);
      color: var(--accent);
    }}

    .act-btn--done {{
      border-color: var(--ok);
      color: var(--ok);
    }}

    .act-btn--err {{
      border-color: var(--err);
      color: var(--err);
    }}

    .icon {{
      flex-shrink: 0;
    }}

    .icon-chev {{
      transition: transform 160ms var(--ease);
    }}

    .row.is-open .icon-chev {{
      transform: rotate(180deg);
    }}

    /* Razor-thin 2px bottom hairline progress indicator (zero layout shift!) */
    .row-progress {{
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 2px;
      background: transparent;
      pointer-events: none;
      overflow: hidden;
    }}

    .row-progress-fill {{
      height: 100%;
      width: 0%;
      background: var(--accent);
      transition: width 120ms var(--ease);
    }}

    .row-progress-fill.is-done {{
      background: var(--ok);
    }}

    .row-progress-fill.is-err {{
      background: var(--err);
    }}

    /* --- Expanded Release Sub-rows --- */
    .sublist {{
      list-style: none;
      margin: 0;
      padding: 4px 0 8px;
      background: var(--bg-sub);
      border-top: 1px solid var(--hairline);
    }}

    .subrow {{
      position: relative;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      height: 40px;
      padding: 0 16px 0 36px;
      transition: background-color 120ms var(--ease);
    }}

    .subrow::before {{
      content: "";
      position: absolute;
      left: 22px;
      top: 0;
      bottom: 0;
      width: 1px;
      background: var(--hairline-strong);
    }}

    .subrow:hover {{
      background: var(--bg-hover);
    }}

    .subrow-name {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--ink-2);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }}

    .subrow:first-child .subrow-name {{
      color: var(--ink-1);
      font-weight: 500;
    }}

    .subrow-end {{
      display: inline-flex;
      align-items: center;
      gap: 12px;
      flex-shrink: 0;
    }}

    .sub-btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 28px;
      min-width: 82px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid var(--hairline-strong);
      background: var(--bg-panel);
      color: var(--ink-1);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      text-decoration: none;
      transition: background-color 120ms var(--ease);
    }}

    .sub-btn:hover {{
      background: var(--bg-active);
    }}

    .sub-btn--accent {{
      background: var(--accent);
      border-color: var(--accent);
      color: #FFFFFF;
    }}

    .sub-btn--accent:hover {{
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }}

    .sub-btn--copied {{
      border-color: var(--ok);
      color: var(--ok);
    }}

    .sub-btn--busy {{
      font-family: var(--font-mono);
      font-variant-numeric: tabular-nums;
      border-color: var(--accent);
      color: var(--accent);
    }}

    .sub-sep {{
      margin-top: 4px;
      padding-top: 4px;
      border-top: 1px solid var(--hairline);
    }}

    .pat-connected-row {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }}

    .pat-connected-info {{
      font-size: 13px;
      color: var(--ink-2);
    }}

    .pat-connected-actions {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }}

    .row-err-msg {{
      padding: 8px 20px 10px;
      background: var(--bg-sub);
      border-top: 1px solid var(--hairline);
      font-size: 12px;
      color: var(--err);
    }}

    .empty {{
      padding: 40px 20px;
      text-align: center;
      font-size: 13px;
      color: var(--ink-3);
    }}

    /* Quiet keyboard legend under palette */
    .hintbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 4px 0;
      font-size: 12px;
      color: var(--ink-3);
      gap: 12px;
      flex-wrap: wrap;
    }}

    .hint-keys {{
      display: inline-flex;
      align-items: center;
      gap: 12px;
    }}

    .hint-item {{
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }}

    .kbd {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 20px;
      height: 20px;
      padding: 0 5px;
      border-radius: 5px;
      border: 1px solid var(--hairline-strong);
      background: var(--bg-panel);
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--ink-2);
    }}

    .sr-only {{
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }}

    [hidden] {{
      display: none !important;
    }}

    .act-btn:focus-visible,
    .sub-btn:focus-visible,
    .icon-btn:focus-visible {{
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }}

    @media (max-width: 560px) {{
      body {{
        padding: 20px 12px 40px;
      }}
      .hintbar {{
        display: none;
      }}
      .row-line {{
        padding: 0 12px 0 16px;
      }}
      .subrow {{
        padding: 0 12px 0 28px;
      }}
      .subrow::before {{
        left: 16px;
      }}
    }}

    @media (prefers-reduced-motion: reduce) {{
      .stage, .row-line, .act-btn, .icon-chev, .row-progress-fill {{
        animation: none;
        transition: none;
      }}
    }}
  </style>
</head>
<body>
  <main class="stage">
    <header class="topbar">
      <div class="title-group">
        <h1 class="site-title">Downloads</h1>
        <span class="site-owner">{owner}</span>
      </div>
      <div class="top-controls">
        <button type="button" id="pat-btn" class="icon-btn" aria-expanded="false" aria-controls="pat-bar">
          <span id="pat-dot" class="dot" hidden></span>
          <svg class="icon" id="pat-lock-icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5"/><path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"/>
          </svg>
          <span id="pat-btn-label">PAT</span>
        </button>
        <button type="button" id="theme-btn" class="icon-btn icon-btn--square" aria-label="테마 전환" title="테마 전환">
          <svg class="icon" id="theme-icon" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="3.25"/>
            <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35 3.6 12.4"/>
          </svg>
        </button>
      </div>
    </header>

    <section class="palette" aria-label="프로젝트 다운로드 목록">
      <div class="search-bar">
        <svg class="icon search-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="7.25" cy="7.25" r="4.75"/><path d="M10.75 10.75 14 14"/>
        </svg>
        <input
          type="search"
          id="search-input"
          class="search-input"
          placeholder="프로젝트 검색..."
          aria-label="프로젝트 검색"
          autocomplete="off"
          spellcheck="false"
        >
        <span id="search-count" class="search-count"></span>
      </div>

      <div id="pat-bar" class="pat-bar" hidden>
        <div id="pat-locked-view">
          <form id="pat-form" class="pat-row" autocomplete="off">
            <input
              type="password"
              id="pat-input"
              class="pat-input"
              placeholder="github_pat_... / ghp_..."
              aria-label="GitHub Personal Access Token"
              spellcheck="false"
              required
            >
            <button type="submit" id="pat-submit" class="act-btn act-btn--primary">연결</button>
          </form>
          <div class="pat-sub">
            <label class="pat-check">
              <input type="checkbox" id="pat-remember">
              <span>이 탭에서만 유지</span>
            </label>
            <span>Fine-grained PAT: Contents · Metadata (Read-only)</span>
          </div>
        </div>
        <div id="pat-unlocked-view" class="pat-connected-row" hidden>
          <span id="pat-connected-info" class="pat-connected-info">비공개 저장소 연결됨</span>
          <div class="pat-connected-actions">
            <button type="button" id="pat-refresh-btn" class="act-btn">새로고침</button>
            <button type="button" id="pat-lock-btn" class="act-btn">잠금</button>
          </div>
        </div>
        <p id="pat-err" class="pat-err" role="alert" hidden></p>
      </div>

      <ul id="repo-list" class="list">
{fallback_rows}
      </ul>
      <div id="repo-empty" class="empty" hidden>일치하는 프로젝트가 없습니다.</div>
    </section>

    <div class="hintbar" aria-hidden="true">
      <div class="hint-keys">
        <span class="hint-item"><kbd class="kbd">↑</kbd><kbd class="kbd">↓</kbd> 이동</span>
        <span class="hint-item"><kbd class="kbd">Enter</kbd> 실행</span>
        <span class="hint-item"><kbd class="kbd">Esc</kbd> 초기화</span>
      </div>
      <span id="pat-hint-right"></span>
    </div>
  </main>

  <div id="live-status" class="sr-only" role="status" aria-live="polite"></div>
  <script id="initial-catalog" type="application/json">{catalog_json}</script>
  <script src="app.js"></script>
</body>
</html>
"""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Build ultra-minimal GitHub Pages downloader.")
    parser.add_argument(
        "--owner",
        default=os.environ.get("GITHUB_REPOSITORY_OWNER", "tjrghks9612-sketch"),
        help="GitHub account login",
    )
    parser.add_argument("--input", type=Path, default=None, help="Optional local catalog JSON")
    parser.add_argument("--output", type=Path, required=True, help="Output directory")
    args = parser.parse_args(argv)

    if args.input is not None:
        catalog = json.loads(args.input.read_text(encoding="utf-8"))
    else:
        catalog = fetch_public_catalog(args.owner, os.environ.get("GITHUB_TOKEN"))

    out_dir: Path = args.output
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")
    (out_dir / "catalog.json").write_text(
        json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "index.html").write_text(render_html(catalog), encoding="utf-8")

    src_dir = Path(__file__).resolve().parent
    shutil.copyfile(src_dir / "app.js", out_dir / "app.js")

    src_fonts = src_dir / "fonts"
    if src_fonts.is_dir():
        dst_fonts = out_dir / "fonts"
        if dst_fonts.exists():
            shutil.rmtree(dst_fonts)
        shutil.copytree(src_fonts, dst_fonts)

    print(
        f"Built minimal hub at {out_dir / 'index.html'} for {catalog['owner']} "
        f"({len(catalog.get('repos') or [])} public repos)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
