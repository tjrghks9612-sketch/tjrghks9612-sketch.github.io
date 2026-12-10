#!/usr/bin/env python3
"""Build a self-contained static GitHub Pages release & source download workbench."""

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
    "%3Crect x='5' y='5' width='22' height='22' rx='5' fill='none' stroke='%233B82F6' stroke-width='1.5' stroke-opacity='0.65'/%3E"
    "%3Cpath d='M16 9.5v9.5m-4-4 4 4 4-4M10.5 22.5h11' fill='none' "
    "stroke='%23FFFFFF' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E"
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


def format_kst_date(iso_ts: str | None) -> str:
    if not iso_ts:
        return ""
    return parse_iso(iso_ts).astimezone(KST).strftime("%Y-%m-%d")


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
    published_at = rel.get("published_at") or rel.get("created_at") or ""
    return {
        "tag": str(rel.get("tag_name") or ""),
        "name": str(rel.get("name") or rel.get("tag_name") or ""),
        "published_at": published_at,
        "published_date": format_kst_date(published_at),
        "total_size": sum(a["size"] for a in assets),
        "total_size_label": format_size(sum(a["size"] for a in assets)),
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
        has_pages = bool(r.get("has_pages"))
        pushed_at = str(r.get("pushed_at") or "")
        language = str(r.get("language") or "")

        repos.append(
            {
                "owner": owner,
                "name": name,
                "description": str(r.get("description") or ""),
                "language": language,
                "private": False,
                "default_branch": default_branch,
                "pushed_at": pushed_at,
                "pushed_date": format_kst_date(pushed_at),
                "has_pages": has_pages,
                "pages_url": f"https://{owner}.github.io/{name}/" if has_pages else None,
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


def pick_spotlight_repo(catalog: dict[str, Any]) -> dict[str, Any] | None:
    repos = catalog.get("repos") or []
    with_rel = [r for r in repos if r.get("release") and r["release"].get("assets")]
    if not with_rel:
        return None
    with_rel.sort(
        key=lambda r: parse_iso(r["release"].get("published_at") or r.get("pushed_at")),
        reverse=True,
    )
    return with_rel[0]


def render_static_fallback_rows(catalog: dict[str, Any]) -> str:
    """Pre-render public repo rows directly in HTML so links work immediately before JS."""
    rows: list[str] = []
    for repo in catalog.get("repos") or []:
        name = html.escape(repo["name"])
        desc = html.escape(repo.get("description") or "")
        branch = html.escape(repo.get("default_branch") or "main")
        pushed = html.escape(repo.get("pushed_date") or "")
        rel = repo.get("release")

        meta_parts = [f'<span class="meta-mono">{branch}</span>']
        if pushed:
            meta_parts.append(f'<span class="meta-mono">{pushed}</span>')
        if rel:
            meta_parts.insert(
                0,
                f'<span class="tag-pill"><span class="status-dot status-dot--ok" aria-hidden="true"></span>{html.escape(rel["tag"])}</span>',
            )

        actions = []
        if rel and rel.get("assets"):
            first = rel["assets"][0]
            actions.append(
                f'<a class="btn btn--primary" href="{html.escape(first["url"], quote=True)}" download>'
                f'<span>릴리즈 ({html.escape(first["size_label"])})</span></a>'
            )
        if repo.get("source_zip_url"):
            cls = "btn btn--secondary" if (rel and rel.get("assets")) else "btn btn--primary"
            actions.append(
                f'<a class="{cls}" href="{html.escape(repo["source_zip_url"], quote=True)}" download>'
                f"<span>소스 ZIP</span></a>"
            )

        desc_html = f'<p class="row-desc">{desc}</p>' if desc else ""
        rows.append(
            f'          <li class="repo-row"><div class="row-main">'
            f'<div class="row-body"><div class="row-head"><span class="row-title">{name}</span>{"".join(meta_parts)}</div>'
            f"{desc_html}</div>"
            f'<div class="row-actions">{"".join(actions)}</div></div></li>'
        )
    return "\n".join(rows)


def render_html(catalog: dict[str, Any]) -> str:
    owner = html.escape(catalog["owner"])
    built_at = html.escape(catalog.get("built_at") or "")
    catalog_json = json.dumps(catalog, ensure_ascii=False).replace("</", "<\\/")
    fallback_rows = render_static_fallback_rows(catalog)

    return f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Release Dispatch — {owner}</title>
  <meta name="description" content="{owner} GitHub 프로젝트 릴리즈 및 소스 ZIP 직접 다운로드 데스크">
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
      /* Light theme (Ink-Slate neutral ramp + Calibrated Cobalt accent) */
      --bg-rail: #ECEFF4;
      --bg-canvas: #F5F7FA;
      --bg-surface: #FFFFFF;
      --bg-raised: #F1F4F8;
      --bg-hover: #E7ECF3;
      --hairline: rgba(17, 24, 39, 0.08);
      --hairline-strong: rgba(17, 24, 39, 0.16);
      --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.85);
      --shadow-card: 0 1px 2px rgba(15, 23, 42, 0.05), 0 6px 20px rgba(15, 23, 42, 0.03);
      --text-primary: #111827;
      --text-secondary: #4B5565;
      --text-muted: #647084;
      --accent: #2563EB;
      --accent-hover: #1D4ED8;
      --accent-soft: rgba(37, 99, 235, 0.09);
      --accent-ink: #1D4ED8;
      --cta-bg: #111827;
      --cta-hover: #1F2937;
      --cta-text: #FFFFFF;
      --ok: #16A34A;
      --ok-soft: rgba(22, 163, 74, 0.10);
      --warn: #B45309;
      --warn-soft: rgba(217, 119, 6, 0.11);
      --err: #DC2626;
      --bar-seg-1: #2563EB;
      --bar-seg-2: #6082B6;
      --bar-seg-3: #94A3B8;
      --bar-seg-4: #CBD5E1;
      --bar-seg-5: #DCE3EC;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --font-sans: "Pretendard", "Malgun Gothic", "Apple SD Gothic Neo", "Segoe UI", sans-serif;
      --font-mono: "JetBrains Mono", "Cascadia Mono", "Consolas", ui-monospace, monospace;
    }}

    @media (prefers-color-scheme: dark) {{
      :root:not([data-theme="light"]) {{
        color-scheme: dark;
        --bg-rail: #0B0D12;
        --bg-canvas: #0F1218;
        --bg-surface: #151922;
        --bg-raised: #1C222E;
        --bg-hover: #232A38;
        --hairline: rgba(238, 240, 245, 0.08);
        --hairline-strong: rgba(238, 240, 245, 0.16);
        --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.07);
        --shadow-card: none;
        --text-primary: #EEF0F5;
        --text-secondary: #A0A8B8;
        --text-muted: #768094;
        --accent: #3B82F6;
        --accent-hover: #60A5FA;
        --accent-soft: rgba(59, 130, 246, 0.14);
        --accent-ink: #60A5FA;
        --cta-bg: #EEF0F5;
        --cta-hover: #FFFFFF;
        --cta-text: #0B0D12;
        --ok: #4CC38A;
        --ok-soft: rgba(76, 195, 138, 0.13);
        --warn: #F5B942;
        --warn-soft: rgba(245, 185, 66, 0.13);
        --err: #E5484D;
        --bar-seg-1: #3B82F6;
        --bar-seg-2: #6482B3;
        --bar-seg-3: #526078;
        --bar-seg-4: #3C475B;
        --bar-seg-5: #2C3445;
      }}
    }}

    :root[data-theme="dark"] {{
      color-scheme: dark;
      --bg-rail: #0B0D12;
      --bg-canvas: #0F1218;
      --bg-surface: #151922;
      --bg-raised: #1C222E;
      --bg-hover: #232A38;
      --hairline: rgba(238, 240, 245, 0.08);
      --hairline-strong: rgba(238, 240, 245, 0.16);
      --top-edge: inset 0 1px 0 rgba(255, 255, 255, 0.07);
      --shadow-card: none;
      --text-primary: #EEF0F5;
      --text-secondary: #A0A8B8;
      --text-muted: #768094;
      --accent: #3B82F6;
      --accent-hover: #60A5FA;
      --accent-soft: rgba(59, 130, 246, 0.14);
      --accent-ink: #60A5FA;
      --cta-bg: #EEF0F5;
      --cta-hover: #FFFFFF;
      --cta-text: #0B0D12;
      --ok: #4CC38A;
      --ok-soft: rgba(76, 195, 138, 0.13);
      --warn: #F5B942;
      --warn-soft: rgba(245, 185, 66, 0.13);
      --err: #E5484D;
      --bar-seg-1: #3B82F6;
      --bar-seg-2: #6482B3;
      --bar-seg-3: #526078;
      --bar-seg-4: #3C475B;
      --bar-seg-5: #2C3445;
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
      background: var(--bg-canvas);
      color: var(--text-primary);
      font-family: var(--font-sans);
      font-size: 14px;
      font-weight: 400;
      line-height: 1.55;
      word-break: keep-all;
      overflow-wrap: anywhere;
      -webkit-font-smoothing: antialiased;
      font-feature-settings: "tnum" 1;
    }}

    .app-shell {{
      display: grid;
      grid-template-columns: 272px minmax(0, 1fr);
      min-height: 100vh;
      max-width: 1440px;
      margin: 0 auto;
    }}

    /* --- Left Rail (Sidebar) --- */
    .rail {{
      background: var(--bg-rail);
      border-right: 1px solid var(--hairline);
      padding: 20px 16px;
      display: flex;
      flex-direction: column;
      gap: 24px;
      position: sticky;
      top: 0;
      height: 100vh;
      overflow-y: auto;
    }}

    .rail-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 4px;
    }}

    .brand {{
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }}

    .brand-mark {{
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: var(--bg-surface);
      border: 1px solid var(--hairline-strong);
      box-shadow: var(--top-edge);
      color: var(--text-primary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }}

    .brand-name {{
      margin: 0;
      font-size: 16px;
      font-weight: 700;
      line-height: 1.2;
      letter-spacing: -0.01em;
    }}

    .brand-owner {{
      margin: 2px 0 0;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      line-height: 1.3;
    }}

    .theme-btn {{
      width: 32px;
      height: 32px;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--bg-surface);
      color: var(--text-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: background-color 140ms var(--ease), color 140ms var(--ease), border-color 140ms var(--ease);
    }}

    .theme-btn:hover {{
      background: var(--bg-hover);
      color: var(--text-primary);
      border-color: var(--hairline-strong);
    }}

    .rail-section-label {{
      margin: 0 0 8px 8px;
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
    }}

    .nav-list {{
      display: flex;
      flex-direction: column;
      gap: 4px;
    }}

    .nav-item {{
      width: 100%;
      height: 36px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 14px;
      font-weight: 500;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      cursor: pointer;
      transition: background-color 140ms var(--ease), color 140ms var(--ease), border-color 140ms var(--ease);
    }}

    .nav-item:hover {{
      background: var(--bg-hover);
      color: var(--text-primary);
    }}

    .nav-item.is-active {{
      background: var(--bg-surface);
      border-color: var(--hairline-strong);
      box-shadow: var(--top-edge);
      color: var(--text-primary);
    }}

    .nav-item-left {{
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }}

    .nav-item-left .icon {{
      color: var(--text-muted);
      flex-shrink: 0;
    }}

    .nav-item.is-active .nav-item-left .icon {{
      color: var(--accent-ink);
    }}

    .nav-count {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }}

    /* --- Private Vault Card inside Rail --- */
    .vault-card {{
      background: var(--bg-surface);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 16px;
      box-shadow: var(--top-edge), var(--shadow-card);
    }}

    .vault-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
    }}

    .vault-title-wrap {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }}

    .vault-title {{
      font-size: 14px;
      font-weight: 700;
      color: var(--text-primary);
    }}

    .vault-state {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
    }}

    .vault-state--live {{
      color: var(--ok);
    }}

    .vault-desc {{
      margin: 0 0 12px;
      font-size: 13px;
      color: var(--text-secondary);
      line-height: 1.5;
    }}

    .vault-form {{
      display: flex;
      flex-direction: column;
      gap: 8px;
    }}

    .input {{
      width: 100%;
      height: 36px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--hairline-strong);
      background: var(--bg-raised);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 13px;
      transition: border-color 140ms var(--ease), background-color 140ms var(--ease);
    }}

    .input::placeholder {{
      color: var(--text-muted);
    }}

    .input:focus {{
      outline: 2px solid var(--accent);
      outline-offset: 1px;
      border-color: var(--accent);
    }}

    .pat-input {{
      font-family: var(--font-mono);
      font-size: 12px;
    }}

    .checkbox-row {{
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--text-secondary);
      cursor: pointer;
      user-select: none;
      margin-top: 4px;
    }}

    .checkbox-row input {{
      margin: 0;
      accent-color: var(--accent);
    }}

    .vault-hint {{
      margin: 12px 0 0;
      padding-top: 12px;
      border-top: 1px solid var(--hairline);
      font-size: 12px;
      color: var(--text-muted);
      line-height: 1.5;
    }}

    .vault-hint code {{
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--text-secondary);
    }}

    .vault-error {{
      margin: 8px 0 0;
      font-size: 12px;
      color: var(--err);
      line-height: 1.45;
    }}

    .vault-connected-actions {{
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
      margin-top: 12px;
    }}

    .rail-foot {{
      margin-top: auto;
      padding: 12px 8px 4px;
      border-top: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 12px;
      color: var(--text-muted);
    }}

    .kbd-row {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }}

    .kbd {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 20px;
      padding: 0 6px;
      border-radius: 5px;
      border: 1px solid var(--hairline-strong);
      background: var(--bg-surface);
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--text-secondary);
    }}

    /* --- Main Workspace Canvas --- */
    .main {{
      padding: 28px 32px 48px;
      display: flex;
      flex-direction: column;
      gap: 24px;
      min-width: 0;
      animation: pageEnter 340ms var(--ease) both;
    }}

    @keyframes pageEnter {{
      from {{
        opacity: 0;
        transform: translateY(8px);
      }}
      to {{
        opacity: 1;
        transform: translateY(0);
      }}
    }}

    /* --- Featured Spotlight Panel (The Crafted Visual Moment) --- */
    .spotlight {{
      position: relative;
      background: var(--bg-surface);
      border: 1px solid var(--hairline);
      border-radius: 16px;
      padding: 24px;
      box-shadow: var(--top-edge), var(--shadow-card);
      display: grid;
      grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr);
      gap: 24px;
      align-items: stretch;
    }}

    .spot-left {{
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 16px;
      min-width: 0;
    }}

    .spot-kicker {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 500;
      color: var(--accent-ink);
    }}

    .spot-title {{
      margin: 8px 0 0;
      font-size: 28px;
      font-weight: 700;
      line-height: 1.2;
      letter-spacing: -0.02em;
      text-wrap: balance;
    }}

    .spot-desc {{
      margin: 8px 0 0;
      font-size: 14px;
      color: var(--text-secondary);
      max-width: 42ch;
    }}

    .spot-metrics {{
      display: flex;
      align-items: baseline;
      gap: 24px;
      padding: 12px 0;
      border-top: 1px solid var(--hairline);
      border-bottom: 1px solid var(--hairline);
      flex-wrap: wrap;
    }}

    .metric {{
      display: flex;
      flex-direction: column;
      gap: 2px;
    }}

    .metric-val {{
      font-family: var(--font-mono);
      font-size: 18px;
      font-weight: 500;
      color: var(--text-primary);
      font-variant-numeric: tabular-nums;
      line-height: 1.2;
    }}

    .metric-label {{
      font-size: 12px;
      color: var(--text-muted);
    }}

    .spot-actions {{
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }}

    /* Right side of Spotlight: Real Data Package Breakdown */
    .spot-right {{
      background: var(--bg-raised);
      border: 1px solid var(--hairline);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
    }}

    .pack-head {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      color: var(--text-muted);
    }}

    .pack-head strong {{
      color: var(--text-primary);
      font-weight: 500;
    }}

    .pack-bar {{
      display: flex;
      gap: 3px;
      height: 8px;
      border-radius: 4px;
      overflow: hidden;
      background: var(--hairline);
    }}

    .pack-seg {{
      height: 100%;
      min-width: 4px;
      border-radius: 2px;
      transition: opacity 140ms var(--ease);
    }}

    .pack-list {{
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }}

    .pack-row {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      min-height: 36px;
      padding: 4px 8px;
      border-radius: 8px;
      transition: background-color 140ms var(--ease);
    }}

    .pack-row:hover {{
      background: var(--bg-surface);
    }}

    .pack-row-left {{
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }}

    .pack-swatch {{
      width: 8px;
      height: 8px;
      border-radius: 2px;
      flex-shrink: 0;
    }}

    .pack-name {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }}

    .pack-row-right {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }}

    .pack-size {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      min-width: 64px;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }}

    /* --- Dispatch List Section --- */
    .catalog-section {{
      display: flex;
      flex-direction: column;
      gap: 12px;
    }}

    .toolbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }}

    .toolbar-left {{
      display: flex;
      align-items: center;
      gap: 12px;
      flex: 1;
      min-width: 240px;
    }}

    .search-wrap {{
      position: relative;
      flex: 1;
      max-width: 400px;
    }}

    .search-icon {{
      position: absolute;
      left: 12px;
      top: 50%;
      transform: translateY(-50%);
      color: var(--text-muted);
      pointer-events: none;
    }}

    .search-input {{
      padding-left: 36px;
      padding-right: 40px;
      background: var(--bg-surface);
    }}

    .search-kbd {{
      position: absolute;
      right: 8px;
      top: 50%;
      transform: translateY(-50%);
      pointer-events: none;
    }}

    .toolbar-right {{
      display: flex;
      align-items: center;
      gap: 8px;
    }}

    .result-meta {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      margin-right: 4px;
    }}

    .sort-group {{
      display: inline-flex;
      padding: 2px;
      border-radius: 8px;
      background: var(--bg-raised);
      border: 1px solid var(--hairline);
    }}

    .sort-btn {{
      height: 28px;
      padding: 0 10px;
      border-radius: 6px;
      border: 0;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 140ms var(--ease), color 140ms var(--ease);
    }}

    .sort-btn.is-active {{
      background: var(--bg-surface);
      color: var(--text-primary);
      box-shadow: var(--top-edge);
    }}

    .catalog-board {{
      background: var(--bg-surface);
      border: 1px solid var(--hairline);
      border-radius: 16px;
      box-shadow: var(--top-edge), var(--shadow-card);
      overflow: hidden;
    }}

    .repo-list {{
      list-style: none;
      margin: 0;
      padding: 0;
    }}

    .repo-row {{
      border-bottom: 1px solid var(--hairline);
      transition: background-color 140ms var(--ease);
    }}

    .repo-row:last-child {{
      border-bottom: 0;
    }}

    .row-main {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 20px;
      padding: 16px 20px;
    }}

    .repo-row:hover > .row-main {{
      background: var(--bg-raised);
    }}

    .row-body {{
      min-width: 0;
      flex: 1;
    }}

    .row-head {{
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }}

    .row-title {{
      font-size: 15px;
      font-weight: 700;
      color: var(--text-primary);
      letter-spacing: -0.01em;
    }}

    .tag-pill {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 22px;
      padding: 0 8px;
      border-radius: 6px;
      background: var(--ok-soft);
      color: var(--ok);
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 500;
    }}

    .private-pill {{
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 22px;
      padding: 0 8px;
      border-radius: 6px;
      background: var(--warn-soft);
      color: var(--warn);
      font-size: 12px;
      font-weight: 500;
    }}

    .meta-mono {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }}

    .row-desc {{
      margin: 4px 0 0;
      font-size: 13px;
      color: var(--text-secondary);
      max-width: 68ch;
    }}

    .row-actions {{
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
      flex-wrap: wrap;
      justify-content: flex-end;
    }}

    /* --- Unified Controls --- */
    .btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      height: 36px;
      padding: 0 14px;
      border-radius: 8px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 140ms var(--ease), border-color 140ms var(--ease), color 140ms var(--ease), transform 120ms var(--ease);
    }}

    .btn:active:not(:disabled) {{
      transform: scale(0.985);
    }}

    .btn:disabled {{
      opacity: 0.55;
      cursor: wait;
    }}

    .btn--sm {{
      height: 32px;
      padding: 0 12px;
      font-size: 12px;
      gap: 6px;
    }}

    .btn--lg {{
      height: 40px;
      padding: 0 16px;
      font-size: 14px;
    }}

    .btn--primary {{
      background: var(--cta-bg);
      color: var(--cta-text);
      border: 1px solid var(--cta-bg);
      box-shadow: var(--top-edge);
    }}

    .btn--primary:hover:not(:disabled) {{
      background: var(--cta-hover);
      border-color: var(--cta-hover);
    }}

    .btn--accent {{
      background: var(--accent);
      color: #FFFFFF;
      border: 1px solid var(--accent);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18);
    }}

    .btn--accent:hover:not(:disabled) {{
      background: var(--accent-hover);
      border-color: var(--accent-hover);
    }}

    .btn--secondary {{
      background: var(--bg-raised);
      color: var(--text-primary);
      border: 1px solid var(--hairline-strong);
    }}

    .btn--secondary:hover:not(:disabled) {{
      background: var(--bg-hover);
    }}

    .btn--ghost {{
      background: transparent;
      color: var(--text-secondary);
      border: 1px solid var(--hairline);
    }}

    .btn--ghost:hover:not(:disabled) {{
      background: var(--bg-hover);
      color: var(--text-primary);
    }}

    .btn-icon {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 32px;
      height: 32px;
      padding: 0;
      border-radius: 8px;
      border: 1px solid var(--hairline);
      background: var(--bg-surface);
      color: var(--text-secondary);
      text-decoration: none;
      cursor: pointer;
      transition: background-color 140ms var(--ease), color 140ms var(--ease), border-color 140ms var(--ease);
    }}

    .btn-icon:hover {{
      background: var(--bg-hover);
      color: var(--text-primary);
      border-color: var(--hairline-strong);
    }}

    .btn-icon .icon-check {{
      display: none;
      color: var(--ok);
    }}

    .btn-icon.is-copied .icon-copy {{
      display: none;
    }}

    .btn-icon.is-copied .icon-check {{
      display: inline-block;
    }}

    .status-dot {{
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--text-muted);
    }}

    .status-dot--ok {{
      background: var(--ok);
    }}

    .icon {{
      flex-shrink: 0;
    }}

    .repo-row.is-open .icon-chevron {{
      transform: rotate(180deg);
    }}

    .icon-chevron {{
      transition: transform 160ms var(--ease);
    }}

    /* --- Expandable Release Drawer --- */
    .drawer-panel {{
      padding: 12px 20px 16px;
      background: var(--bg-raised);
      border-top: 1px solid var(--hairline);
    }}

    .drawer-note {{
      margin: 0 0 12px;
      font-size: 13px;
      color: var(--text-secondary);
    }}

    .drawer-note--err {{
      color: var(--err);
    }}

    .drawer-note code {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-primary);
    }}

    .asset-sublist {{
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }}

    .asset-item {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 12px;
      border-radius: 8px;
      background: var(--bg-surface);
      border: 1px solid var(--hairline);
    }}

    .asset-left {{
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 0;
      flex: 1;
    }}

    .asset-name {{
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }}

    .asset-meter {{
      height: 3px;
      width: 100%;
      max-width: 240px;
      border-radius: 2px;
      background: var(--hairline);
      overflow: hidden;
    }}

    .asset-meter-fill {{
      height: 100%;
      background: var(--accent);
      border-radius: 2px;
    }}

    .asset-right {{
      display: inline-flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }}

    .asset-size {{
      min-width: 68px;
      text-align: right;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }}

    /* --- Progress Slot --- */
    .progress-slot {{
      padding: 0 20px 16px;
    }}

    .progress-row {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 6px;
      font-size: 12px;
    }}

    .progress-text {{
      font-family: var(--font-mono);
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }}

    .progress-text.is-error {{
      color: var(--err);
    }}

    .progress-track {{
      height: 6px;
      border-radius: 4px;
      background: var(--hairline);
      overflow: hidden;
    }}

    .progress-fill {{
      height: 100%;
      background: var(--accent);
      border-radius: 4px;
      transition: width 140ms var(--ease);
    }}

    .progress-fill.is-done {{
      background: var(--ok);
    }}

    .progress-fill.is-error {{
      background: var(--err);
    }}

    .btn-link {{
      background: none;
      border: 0;
      padding: 0;
      color: var(--text-muted);
      font-family: inherit;
      font-size: 12px;
      text-decoration: underline;
      cursor: pointer;
    }}

    .empty-state {{
      padding: 48px 24px;
      text-align: center;
      color: var(--text-muted);
      font-size: 14px;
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

    .btn:focus-visible,
    .btn-icon:focus-visible,
    .nav-item:focus-visible,
    .sort-btn:focus-visible,
    .theme-btn:focus-visible {{
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }}

    /* --- Responsive --- */
    @media (max-width: 1080px) {{
      .spotlight {{
        grid-template-columns: 1fr;
      }}
    }}

    @media (max-width: 860px) {{
      .app-shell {{
        grid-template-columns: 1fr;
      }}
      .rail {{
        position: static;
        height: auto;
        border-right: 0;
        border-bottom: 1px solid var(--hairline);
        gap: 16px;
      }}
      .rail-foot {{
        display: none;
      }}
      .main {{
        padding: 20px 16px 36px;
      }}
      .row-main {{
        flex-direction: column;
        align-items: stretch;
        gap: 12px;
        padding: 16px;
      }}
      .row-actions {{
        justify-content: flex-start;
      }}
      .search-wrap {{
        max-width: none;
      }}
    }}

    @media (prefers-reduced-motion: reduce) {{
      .main, .btn, .nav-item, .repo-row, .progress-fill, .icon-chevron {{
        animation: none;
        transition: none;
      }}
    }}
  </style>
</head>
<body>
  <div class="app-shell">
    <aside class="rail" aria-label="저장소 탐색 및 비공개 인증">
      <div class="rail-head">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">
            <svg class="icon" viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2.5" y="2.5" width="15" height="15" rx="3.5" stroke-opacity="0.35"/>
              <path d="M10 5.5v6.5"/>
              <path d="M7.25 9.5 10 12.25 12.75 9.5"/>
              <path d="M6.25 14.5h7.5"/>
            </svg>
          </span>
          <div>
            <h1 class="brand-name">Release Dispatch</h1>
            <p class="brand-owner">{owner}</p>
          </div>
        </div>
        <button type="button" id="theme-toggle-btn" class="theme-btn" aria-label="테마 전환" title="라이트/다크 모드 전환">
          <svg class="icon" id="theme-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="3.25"/>
            <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35 3.6 12.4"/>
          </svg>
        </button>
      </div>

      <nav aria-label="프로젝트 필터">
        <p class="rail-section-label">목록 필터</p>
        <div id="filter-nav" class="nav-list" role="tablist"></div>
      </nav>

      <section class="vault-card" aria-label="비공개 저장소 연결">
        <div class="vault-head">
          <span class="vault-title-wrap">
            <span id="vault-dot" class="status-dot" aria-hidden="true"></span>
            <span class="vault-title">비공개 저장소</span>
          </span>
          <span id="vault-state" class="vault-state">잠김</span>
        </div>

        <div id="vault-locked">
          <p class="vault-desc">PAT를 입력하면 비공개 저장소 소스를 브라우저에서 바로 ZIP으로 묶어 내려받습니다.</p>
          <form id="pat-form" class="vault-form" autocomplete="off">
            <input
              type="password"
              id="pat-input"
              class="input pat-input"
              placeholder="github_pat_... / ghp_..."
              aria-label="GitHub Personal Access Token"
              spellcheck="false"
              required
            >
            <button type="submit" id="pat-submit" class="btn btn--primary">토큰 연결</button>
            <label class="checkbox-row">
              <input type="checkbox" id="pat-remember">
              <span>이 탭이 열려 있는 동안 유지</span>
            </label>
          </form>
          <p id="pat-error" class="vault-error" role="alert" hidden></p>
          <p class="vault-hint">권장 권한: Fine-grained PAT<br><code>Contents</code> · <code>Metadata</code> (Read-only)</p>
        </div>

        <div id="vault-unlocked" hidden>
          <p id="vault-connected-desc" class="vault-desc">비공개 저장소가 연결되어 있습니다.</p>
          <div class="vault-connected-actions">
            <button type="button" id="pat-refresh-btn" class="btn btn--secondary btn--sm">새로고침</button>
            <button type="button" id="pat-lock-btn" class="btn btn--ghost btn--sm">잠금</button>
          </div>
        </div>
      </section>

      <footer class="rail-foot">
        <div class="kbd-row">
          <span>빠른 검색</span>
          <kbd class="kbd">/</kbd>
        </div>
        <div class="kbd-row">
          <span>검색 초기화</span>
          <kbd class="kbd">Esc</kbd>
        </div>
        <div class="kbd-row">
          <span>빌드 기준</span>
          <span class="meta-mono">{built_at}</span>
        </div>
      </footer>
    </aside>

    <main class="main">
      <section id="spotlight-slot" class="spotlight" aria-label="최신 대표 릴리즈" hidden></section>

      <section class="catalog-section" aria-label="전체 저장소 목록">
        <div class="toolbar">
          <div class="toolbar-left">
            <div class="search-wrap">
              <svg class="icon search-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="7.25" cy="7.25" r="4.75"/>
                <path d="M10.75 10.75 14 14"/>
              </svg>
              <input
                type="search"
                id="search-input"
                class="input search-input"
                placeholder="프로젝트 검색 (swp, ax, csv)"
                aria-label="프로젝트 검색"
              >
              <kbd class="kbd search-kbd" aria-hidden="true">/</kbd>
            </div>
          </div>

          <div class="toolbar-right">
            <span id="result-meta" class="result-meta"></span>
            <div id="sort-group" class="sort-group" role="group" aria-label="정렬 기준">
              <button type="button" class="sort-btn is-active" data-sort="updated">최신순</button>
              <button type="button" class="sort-btn" data-sort="name">이름순</button>
            </div>
          </div>
        </div>

        <div class="catalog-board">
          <ul id="repo-list" class="repo-list">
{fallback_rows}
          </ul>
          <div id="repo-empty" class="empty-state" hidden>조건에 맞는 저장소가 없습니다.</div>
        </div>
      </section>
    </main>
  </div>

  <div id="live-status" class="sr-only" role="status" aria-live="polite"></div>
  <script id="initial-catalog" type="application/json">{catalog_json}</script>
  <script src="app.js"></script>
</body>
</html>
"""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build static GitHub Pages download hub."
    )
    parser.add_argument(
        "--owner",
        default=os.environ.get("GITHUB_REPOSITORY_OWNER", "tjrghks9612-sketch"),
        help="GitHub account login",
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=None,
        help="Optional local catalog JSON file for offline builds",
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Output directory for static site",
    )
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
        f"Built hub at {out_dir / 'index.html'} for {catalog['owner']} "
        f"({len(catalog.get('repos') or [])} public repos)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
