#!/usr/bin/env python3
"""Build a self-contained static GitHub Pages hub for all public repos + optional PAT private unlock."""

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
    "%3Crect width='32' height='32' rx='7' fill='%2318181B'/%3E"
    "%3Cpath d='M16 8v11m-4.5-4.5L16 19l4.5-4.5M9.5 23h13' fill='none' "
    "stroke='%23FFFFFF' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E"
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
    assets.sort(key=lambda item: (0 if "-full-" in item["name"].lower() else 1, item["name"].lower()))
    published_at = rel.get("published_at") or rel.get("created_at") or ""
    return {
        "tag": str(rel.get("tag_name") or ""),
        "name": str(rel.get("name") or rel.get("tag_name") or ""),
        "published_at": published_at,
        "published_date": format_kst_date(published_at),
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

        repos.append(
            {
                "owner": owner,
                "name": name,
                "description": str(r.get("description") or ""),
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


def render_static_fallback_rows(catalog: dict[str, Any]) -> str:
    """Pre-render public repo rows directly in HTML so links work even before/without JS."""
    rows: list[str] = []
    for repo in catalog.get("repos") or []:
        name = html.escape(repo["name"])
        desc = html.escape(repo.get("description") or "")
        branch = html.escape(repo.get("default_branch") or "main")
        pushed = html.escape(repo.get("pushed_date") or "")
        rel = repo.get("release")

        badges = ""
        if rel:
            badges += f'<span class="pill pill--tag"><span class="dot-live" aria-hidden="true"></span>{html.escape(rel["tag"])}</span>'
        badges += f'<span class="pill pill--branch">{branch}</span>'

        actions = ""
        if rel and rel.get("assets"):
            first = rel["assets"][0]
            actions += (
                f'<a class="btn btn--primary" href="{html.escape(first["url"], quote=True)}" download>'
                f'<span>릴리즈 ({html.escape(first["size_label"])})</span></a>'
            )
        if repo.get("source_zip_url"):
            cls = "btn btn--secondary" if (rel and rel.get("assets")) else "btn btn--primary"
            actions += (
                f'<a class="{cls}" href="{html.escape(repo["source_zip_url"], quote=True)}" download>'
                f"<span>소스 ZIP</span></a>"
            )

        desc_html = f'<p class="repo-desc">{desc}</p>' if desc else ""
        date_html = f'<p class="repo-meta">최근 업데이트 {pushed}</p>' if pushed else ""
        rows.append(
            f'        <li class="repo-item"><div class="repo-main">'
            f'<div class="repo-info"><div class="repo-heading"><span class="repo-name">{name}</span>{badges}</div>'
            f"{desc_html}{date_html}</div>"
            f'<div class="repo-actions">{actions}</div></div></li>'
        )
    return "\n".join(rows)


def render_html(catalog: dict[str, Any]) -> str:
    owner = html.escape(catalog["owner"])
    built_at = html.escape(catalog.get("built_at") or "")
    # Escape </script> safely inside JSON script tag
    catalog_json = json.dumps(catalog, ensure_ascii=False).replace("</", "<\\/")
    fallback_rows = render_static_fallback_rows(catalog)

    return f"""<!DOCTYPE html>
<html lang="ko">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{owner} 다운로드 허브</title>
  <meta name="description" content="{owner} GitHub 프로젝트 릴리즈 및 소스 ZIP 직접 다운로드 허브">
  <link rel="icon" href="{FAVICON_DATA_URI}">
  <style>
    :root {{
      --bg-page: #F4F4F5;
      --bg-surface: #FFFFFF;
      --bg-subtle: #FAFAFB;
      --bg-hover: #F0F0F3;
      --border-hairline: #E4E4E7;
      --border-strong: #D4D4D8;
      --text-primary: #18181B;
      --text-secondary: #52525B;
      --text-muted: #71717A;
      --cta-bg: #18181B;
      --cta-hover: #27272A;
      --cta-text: #FFFFFF;
      --pill-bg: #F1F1F4;
      --pill-private-bg: #FEF3C7;
      --pill-private-text: #92400E;
      --dot-live: #16A34A;
      --color-err: #DC2626;
      --focus-ring: #18181B;
      --shadow-board: 0 1px 2px rgba(24, 24, 27, 0.04);
    }}

    @media (prefers-color-scheme: dark) {{
      :root {{
        --bg-page: #141416;
        --bg-surface: #1A1A1D;
        --bg-subtle: #1E1E22;
        --bg-hover: #25252B;
        --border-hairline: #2A2A30;
        --border-strong: #3A3A43;
        --text-primary: #F4F4F5;
        --text-secondary: #A1A1AA;
        --text-muted: #7C7C86;
        --cta-bg: #F4F4F5;
        --cta-hover: #FFFFFF;
        --cta-text: #141416;
        --pill-bg: #25252B;
        --pill-private-bg: #3A2E14;
        --pill-private-text: #FCD34D;
        --dot-live: #22C55E;
        --color-err: #F87171;
        --focus-ring: #F4F4F5;
        --shadow-board: 0 1px 3px rgba(0, 0, 0, 0.35);
      }}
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
      background: var(--bg-page);
      color: var(--text-primary);
      font-family: "Pretendard", "SUIT", "Malgun Gothic", "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif;
      font-size: 14px;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
      padding: 28px 16px 48px;
    }}

    .shell {{
      width: 100%;
      max-width: 860px;
      margin: 0 auto;
    }}

    .board {{
      background: var(--bg-surface);
      border: 1px solid var(--border-hairline);
      border-radius: 10px;
      box-shadow: var(--shadow-board);
      overflow: hidden;
    }}

    .board-header {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 18px 22px;
      border-bottom: 1px solid var(--border-hairline);
      flex-wrap: wrap;
    }}

    .brand {{
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }}

    .brand-mark {{
      width: 32px;
      height: 32px;
      border-radius: 7px;
      background: var(--cta-bg);
      color: var(--cta-text);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }}

    .brand-title {{
      margin: 0;
      font-size: 17px;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.25;
    }}

    .brand-sub {{
      margin: 2px 0 0;
      font-size: 12.5px;
      color: var(--text-secondary);
    }}

    .header-actions {{
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }}

    .connected-bar {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }}

    .connected-pill {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid var(--border-hairline);
      background: var(--bg-subtle);
      font-size: 12.5px;
      font-weight: 600;
      color: var(--text-primary);
    }}

    .pat-drawer {{
      padding: 16px 22px;
      background: var(--bg-subtle);
      border-bottom: 1px solid var(--border-hairline);
    }}

    .pat-form {{
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }}

    .input {{
      height: 34px;
      padding: 0 11px;
      border-radius: 6px;
      border: 1px solid var(--border-strong);
      background: var(--bg-surface);
      color: var(--text-primary);
      font-family: inherit;
      font-size: 13px;
    }}

    .input:focus {{
      outline: 2px solid var(--focus-ring);
      outline-offset: 1px;
    }}

    .pat-input {{
      flex: 1;
      min-width: 240px;
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
    }}

    .pat-meta {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-top: 10px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--text-secondary);
    }}

    .checkbox-label {{
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      user-select: none;
    }}

    .pat-error {{
      margin: 10px 0 0;
      font-size: 12.5px;
      color: var(--color-err);
    }}

    .toolbar {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 22px;
      border-bottom: 1px solid var(--border-hairline);
      flex-wrap: wrap;
    }}

    .search-input {{
      width: 260px;
      max-width: 100%;
    }}

    .filter-tabs {{
      display: inline-flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
    }}

    .tab-btn {{
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 30px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
    }}

    .tab-btn:hover {{
      background: var(--bg-hover);
      color: var(--text-primary);
    }}

    .tab-btn.is-active {{
      background: var(--bg-subtle);
      border-color: var(--border-strong);
      color: var(--text-primary);
    }}

    .tab-count {{
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
      font-size: 11.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }}

    .repo-list {{
      list-style: none;
      margin: 0;
      padding: 0;
    }}

    .repo-item {{
      border-bottom: 1px solid var(--border-hairline);
    }}

    .repo-item:last-child {{
      border-bottom: 0;
    }}

    .repo-main {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 15px 22px;
    }}

    .repo-info {{
      min-width: 0;
      flex: 1;
    }}

    .repo-heading {{
      display: flex;
      align-items: center;
      gap: 7px;
      flex-wrap: wrap;
    }}

    .repo-name {{
      font-size: 15px;
      font-weight: 600;
      letter-spacing: -0.01em;
      color: var(--text-primary);
      word-break: break-word;
    }}

    .pill {{
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--pill-bg);
      color: var(--text-secondary);
      font-size: 11.5px;
      font-weight: 600;
      line-height: 1.5;
    }}

    .pill--tag {{
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
      color: var(--text-primary);
    }}

    .pill--branch {{
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
      color: var(--text-muted);
    }}

    .pill--private {{
      background: var(--pill-private-bg);
      color: var(--pill-private-text);
    }}

    .dot-live {{
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--dot-live);
      flex-shrink: 0;
    }}

    .repo-desc {{
      margin: 4px 0 0;
      font-size: 13px;
      color: var(--text-secondary);
    }}

    .repo-meta {{
      margin: 3px 0 0;
      font-size: 11.5px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }}

    .repo-actions {{
      display: flex;
      align-items: center;
      gap: 7px;
      flex-shrink: 0;
      flex-wrap: wrap;
      justify-content: flex-end;
    }}

    .btn {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 33px;
      padding: 0 12px;
      border-radius: 6px;
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      cursor: pointer;
      transition: background-color 120ms ease, border-color 120ms ease;
    }}

    .btn:disabled {{
      opacity: 0.55;
      cursor: wait;
    }}

    .btn--sm {{
      height: 29px;
      padding: 0 10px;
      font-size: 12px;
    }}

    .btn--primary {{
      background: var(--cta-bg);
      color: var(--cta-text);
      border: 1px solid var(--cta-bg);
    }}

    .btn--primary:hover:not(:disabled) {{
      background: var(--cta-hover);
      border-color: var(--cta-hover);
    }}

    .btn--secondary {{
      background: var(--bg-surface);
      color: var(--text-primary);
      border: 1px solid var(--border-strong);
    }}

    .btn--secondary:hover:not(:disabled) {{
      background: var(--bg-hover);
    }}

    .btn--ghost {{
      background: transparent;
      color: var(--text-secondary);
      border: 1px solid var(--border-hairline);
    }}

    .btn--ghost:hover:not(:disabled) {{
      background: var(--bg-hover);
      color: var(--text-primary);
    }}

    .btn-icon {{
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 33px;
      height: 33px;
      padding: 0;
      border-radius: 6px;
      border: 1px solid var(--border-hairline);
      background: var(--bg-surface);
      color: var(--text-secondary);
      text-decoration: none;
      cursor: pointer;
    }}

    .btn-icon--sm {{
      width: 29px;
      height: 29px;
    }}

    .btn-icon:hover {{
      background: var(--bg-hover);
      color: var(--text-primary);
      border-color: var(--border-strong);
    }}

    .btn-icon .icon-check {{
      display: none;
      color: var(--dot-live);
    }}

    .btn-icon.is-copied .icon-copy {{
      display: none;
    }}

    .btn-icon.is-copied .icon-check {{
      display: inline-block;
    }}

    .repo-item.is-open .icon-chevron {{
      transform: rotate(180deg);
    }}

    .drawer-panel {{
      padding: 10px 22px 14px;
      background: var(--bg-subtle);
      border-top: 1px solid var(--border-hairline);
    }}

    .drawer-note {{
      margin: 0 0 8px;
      font-size: 12px;
      color: var(--text-secondary);
    }}

    .drawer-note--err {{
      color: var(--color-err);
    }}

    .asset-sublist {{
      list-style: none;
      margin: 0;
      padding: 0;
    }}

    .asset-item {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 0;
      border-bottom: 1px solid var(--border-hairline);
    }}

    .asset-item:last-child {{
      border-bottom: 0;
      padding-bottom: 0;
    }}

    .asset-name {{
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
      font-size: 12px;
      color: var(--text-primary);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }}

    .asset-right {{
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }}

    .asset-size {{
      min-width: 64px;
      text-align: right;
      font-family: "Cascadia Mono", "Consolas", ui-monospace, monospace;
      font-size: 12px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      margin-right: 2px;
    }}

    .progress-slot {{
      padding: 0 22px 14px;
    }}

    .progress-row {{
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 5px;
      font-size: 12px;
    }}

    .progress-text {{
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }}

    .progress-text.is-error {{
      color: var(--color-err);
    }}

    .progress-track {{
      height: 5px;
      border-radius: 999px;
      background: var(--border-hairline);
      overflow: hidden;
    }}

    .progress-fill {{
      height: 100%;
      background: var(--cta-bg);
      transition: width 120ms ease;
    }}

    .progress-fill.is-done {{
      background: var(--dot-live);
    }}

    .progress-fill.is-error {{
      background: var(--color-err);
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
      padding: 36px 22px;
      text-align: center;
      color: var(--text-muted);
      font-size: 13px;
    }}

    .footnote {{
      margin: 12px 4px 0;
      font-size: 12px;
      color: var(--text-muted);
      display: flex;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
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
    .tab-btn:focus-visible {{
      outline: 2px solid var(--focus-ring);
      outline-offset: 2px;
    }}

    @media (max-width: 680px) {{
      body {{
        padding: 14px 12px 32px;
      }}
      .board-header,
      .pat-drawer,
      .toolbar,
      .repo-main,
      .drawer-panel {{
        padding-left: 16px;
        padding-right: 16px;
      }}
      .repo-main {{
        flex-direction: column;
        align-items: stretch;
        gap: 12px;
      }}
      .repo-actions {{
        justify-content: flex-start;
      }}
      .search-input {{
        width: 100%;
      }}
    }}
  </style>
</head>
<body>
  <main class="shell">
    <section class="board" aria-label="GitHub 프로젝트 다운로드 허브">
      <header class="board-header">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M8 2.5v7.5"/><path d="M4.75 7.25 8 10.5l3.25-3.25"/><path d="M2.75 13h10.5"/>
            </svg>
          </span>
          <div>
            <h1 class="brand-title">{owner} 다운로드 허브</h1>
            <p class="brand-sub">레포지토리 페이지 없이 릴리즈와 소스 ZIP을 바로 다운로드</p>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" id="pat-toggle-btn" class="btn btn--secondary">비공개 레포 열기 (PAT)</button>
          <div id="pat-connected" class="connected-bar" hidden>
            <span class="connected-pill"><span class="dot-live" aria-hidden="true"></span><span id="pat-connected-label">비공개 연결됨</span></span>
            <button type="button" id="pat-refresh-btn" class="btn btn--ghost btn--sm">새로고침</button>
            <button type="button" id="pat-lock-btn" class="btn btn--secondary btn--sm">잠금</button>
          </div>
        </div>
      </header>

      <div id="pat-drawer" class="pat-drawer" hidden>
        <form id="pat-form" class="pat-form" autocomplete="off">
          <input
            type="password"
            id="pat-input"
            class="input pat-input"
            placeholder="GitHub Personal Access Token (github_pat_... 또는 ghp_...)"
            aria-label="GitHub Personal Access Token"
            spellcheck="false"
            required
          >
          <button type="submit" id="pat-submit" class="btn btn--primary">연결</button>
        </form>
        <div class="pat-meta">
          <label class="checkbox-label">
            <input type="checkbox" id="pat-remember">
            <span>이 탭이 열려 있는 동안만 토큰 유지 (탭을 닫으면 삭제)</span>
          </label>
          <span>Fine-grained PAT 권장 권한: Contents (Read-only), Metadata (Read-only)</span>
        </div>
        <p id="pat-error" class="pat-error" role="alert" hidden></p>
      </div>

      <div class="toolbar">
        <input
          type="search"
          id="search-input"
          class="input search-input"
          placeholder="프로젝트 검색 (예: swp, ax, csv)..."
          aria-label="프로젝트 검색"
        >
        <div id="filter-tabs" class="filter-tabs" role="tablist" aria-label="프로젝트 필터"></div>
      </div>

      <ul id="repo-list" class="repo-list">
{fallback_rows}
      </ul>
      <div id="repo-empty" class="empty-state" hidden>조건에 맞는 프로젝트가 없습니다.</div>
    </section>

    <footer class="footnote">
      <span>공개 목록은 자동 갱신되며, 비공개 레포는 토큰 연결 시 브라우저에서 직접 ZIP으로 묶어 내려받습니다.</span>
      <span>기준 시각 {built_at}</span>
    </footer>
    <div id="live-status" class="sr-only" role="status" aria-live="polite"></div>
  </main>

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

    src_app_js = Path(__file__).resolve().parent / "app.js"
    shutil.copyfile(src_app_js, out_dir / "app.js")

    print(
        f"Built hub at {out_dir / 'index.html'} for {catalog['owner']} "
        f"({len(catalog.get('repos') or [])} public repos)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
