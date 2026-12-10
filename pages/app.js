/* Zero-dependency GitHub Projects Download Workbench + pure-JS PKZIP writer */
(function () {
  "use strict";

  var STORAGE_KEY = "gh_hub_pat_session";
  var THEME_KEY = "hub_theme";
  var API_BASE = "https://api.github.com";
  var MAX_CONCURRENCY = 8;

  // --- IEEE 802.3 CRC-32 table ---
  var CRC_TABLE = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    CRC_TABLE[n] = c >>> 0;
  }

  function crc32(bytes) {
    var crc = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function toDosDateTime(date) {
    var d = date || new Date();
    var year = Math.max(1980, Math.min(2107, d.getFullYear()));
    var dosTime =
      ((d.getHours() & 0x1f) << 11) |
      ((d.getMinutes() & 0x3f) << 5) |
      ((d.getSeconds() >> 1) & 0x1f);
    var dosDate =
      (((year - 1980) & 0x7f) << 9) |
      (((d.getMonth() + 1) & 0x0f) << 5) |
      (d.getDate() & 0x1f);
    return { dosTime: dosTime, dosDate: dosDate };
  }

  var ALREADY_COMPRESSED_RE = /\.(zip|gz|tgz|bz2|xz|7z|rar|png|jpe?g|gif|webp|woff2?|mp4|mp3|onnx|npz|pyc|whl)$/i;

  function canDeflateRaw() {
    return typeof CompressionStream === "function";
  }

  function deflateRaw(bytes) {
    var cs = new CompressionStream("deflate-raw");
    var readPromise = new Response(cs.readable).arrayBuffer();
    var writer = cs.writable.getWriter();
    return writer
      .write(bytes)
      .then(function () {
        return writer.close();
      })
      .then(function () {
        return readPromise;
      })
      .then(function (buf) {
        return new Uint8Array(buf);
      });
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder === "function") {
      return new TextEncoder().encode(str);
    }
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.charCodeAt(i);
      if (cp < 0x80) {
        out.push(cp);
      } else if (cp < 0x800) {
        out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else {
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function buildZipBlob(entries) {
    if (entries.length > 65535) {
      return Promise.reject(new Error("파일 수가 65,535개를 초과하여 브라우저 ZIP으로 묶을 수 없습니다."));
    }
    var now = toDosDateTime(new Date());
    var useDeflate = canDeflateRaw();

    var preparedPromise = Promise.all(
      entries.map(function (entry) {
        var nameBytes = encodeUtf8(entry.path.replace(/^\/+/, ""));
        var raw = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
        var checksum = crc32(raw);

        if (useDeflate && raw.length >= 64 && !ALREADY_COMPRESSED_RE.test(entry.path)) {
          return deflateRaw(raw)
            .then(function (compressed) {
              if (compressed.length < raw.length) {
                return {
                  nameBytes: nameBytes,
                  data: compressed,
                  uncompressedSize: raw.length,
                  compressedSize: compressed.length,
                  crc: checksum,
                  method: 8,
                };
              }
              return {
                nameBytes: nameBytes,
                data: raw,
                uncompressedSize: raw.length,
                compressedSize: raw.length,
                crc: checksum,
                method: 0,
              };
            })
            .catch(function () {
              return {
                nameBytes: nameBytes,
                data: raw,
                uncompressedSize: raw.length,
                compressedSize: raw.length,
                crc: checksum,
                method: 0,
              };
            });
        }

        return Promise.resolve({
          nameBytes: nameBytes,
          data: raw,
          uncompressedSize: raw.length,
          compressedSize: raw.length,
          crc: checksum,
          method: 0,
        });
      })
    );

    return preparedPromise.then(function (items) {
      var localParts = [];
      var centralParts = [];
      var offset = 0;
      var centralSize = 0;

      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var nameLen = it.nameBytes.length;

        var lfh = new ArrayBuffer(30);
        var lv = new DataView(lfh);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, 0x0800, true);
        lv.setUint16(8, it.method, true);
        lv.setUint16(10, now.dosTime, true);
        lv.setUint16(12, now.dosDate, true);
        lv.setUint32(14, it.crc, true);
        lv.setUint32(18, it.compressedSize, true);
        lv.setUint32(22, it.uncompressedSize, true);
        lv.setUint16(26, nameLen, true);
        lv.setUint16(28, 0, true);

        localParts.push(new Uint8Array(lfh), it.nameBytes, it.data);

        var cdh = new ArrayBuffer(46);
        var cv = new DataView(cdh);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, 0x0800, true);
        cv.setUint16(10, it.method, true);
        cv.setUint16(12, now.dosTime, true);
        cv.setUint16(14, now.dosDate, true);
        cv.setUint32(16, it.crc, true);
        cv.setUint32(20, it.compressedSize, true);
        cv.setUint32(24, it.uncompressedSize, true);
        cv.setUint16(28, nameLen, true);
        cv.setUint16(30, 0, true);
        cv.setUint16(32, 0, true);
        cv.setUint16(34, 0, true);
        cv.setUint16(36, 0, true);
        cv.setUint32(38, 0, true);
        cv.setUint32(42, offset, true);

        centralParts.push(new Uint8Array(cdh), it.nameBytes);
        offset += 30 + nameLen + it.compressedSize;
        centralSize += 46 + nameLen;
      }

      var eocd = new ArrayBuffer(22);
      var ev = new DataView(eocd);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(4, 0, true);
      ev.setUint16(6, 0, true);
      ev.setUint16(8, items.length, true);
      ev.setUint16(10, items.length, true);
      ev.setUint32(12, centralSize, true);
      ev.setUint32(16, offset, true);
      ev.setUint16(20, 0, true);

      var allParts = localParts.concat(centralParts, [new Uint8Array(eocd)]);
      return new Blob(allParts, { type: "application/zip" });
    });
  }

  if (typeof window !== "undefined") {
    window.__hubBuildZipBlob = buildZipBlob;
  }
  if (typeof document === "undefined") {
    return;
  }

  // --- Utilities ---
  function escapeSel(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return String(str).replace(/["\\]/g, "\\$&");
  }

  function formatSize(bytes) {
    if (bytes == null || isNaN(bytes)) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function formatKstDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
    var y = kst.getUTCFullYear();
    var m = String(kst.getUTCMonth() + 1).padStart(2, "0");
    var day = String(kst.getUTCDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_) {
      ok = false;
    }
    document.body.removeChild(ta);
    return ok;
  }

  function triggerBlobDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 30000);
  }

  // --- Unified 16px stroke-1.5 Lucide-style icons ---
  function svg(paths, cls) {
    return (
      '<svg class="icon' + (cls ? " " + cls : "") + '" viewBox="0 0 16 16" width="16" height="16" fill="none" ' +
      'stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      paths + "</svg>"
    );
  }

  var ICON_DL = svg('<path d="M8 2.5v7.5"/><path d="M4.75 7.25 8 10.5l3.25-3.25"/><path d="M2.75 13h10.5"/>');
  var ICON_COPY = svg('<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5"/>', "icon-copy");
  var ICON_CHECK = svg('<path d="M3.25 8.5 6.5 11.75 12.75 4.75"/>', "icon-check");
  var ICON_CHEVRON = svg('<path d="M4.5 6.25 8 9.75l3.5-3.5"/>', "icon-chevron");
  var ICON_EXT = svg('<path d="M6.5 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5A1.25 1.25 0 0 0 3.75 13.5h7.5a1.25 1.25 0 0 0 1.25-1.25V9.5"/><path d="M9.5 2.5h4v4"/><path d="M7.5 8.5l6-6"/>');
  var ICON_GRID = svg('<rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1"/><rect x="9" y="2.25" width="4.75" height="4.75" rx="1"/><rect x="2.25" y="9" width="4.75" height="4.75" rx="1"/><rect x="9" y="9" width="4.75" height="4.75" rx="1"/>');
  var ICON_PKG = svg('<path d="M8 2 13.5 5v6L8 14 2.5 11V5L8 2z"/><path d="M2.5 5 8 8l5.5-3"/><path d="M8 8v6"/>');
  var ICON_GLOBE = svg('<circle cx="8" cy="8" r="5.75"/><path d="M2.5 8h11"/><path d="M8 2.25a8.5 8.5 0 0 1 0 11.5 8.5 8.5 0 0 1 0-11.5z"/>');
  var ICON_LOCK = svg('<rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5"/><path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"/>');
  var ICON_SUN = '<circle cx="8" cy="8" r="3.25"/><path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M12.4 3.6l-1.05 1.05M4.65 11.35 3.6 12.4"/>';
  var ICON_MOON = '<path d="M13.25 9.85A5.5 5.5 0 0 1 6.15 2.75a5.75 5.75 0 1 0 7.1 7.1z"/>';

  // --- GitHub API ---
  function apiFetch(pathOrUrl, token, options) {
    var opts = options || {};
    var url = pathOrUrl.indexOf("https://") === 0 ? pathOrUrl : API_BASE + pathOrUrl;
    var headers = { Accept: opts.accept || "application/vnd.github+json" };
    if (token) headers.Authorization = "Bearer " + token;
    return fetch(url, { method: "GET", headers: headers, signal: opts.signal }).then(function (resp) {
      if (!resp.ok) {
        return resp.text().catch(function () { return ""; }).then(function (body) {
          var err = new Error("HTTP " + resp.status);
          err.status = resp.status;
          err.body = body;
          throw err;
        });
      }
      if (opts.raw) {
        return resp.arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
      }
      return resp.json();
    });
  }

  function collectTreeBlobs(owner, repo, branch, token, signal, onTreeProgress) {
    return apiFetch(
      "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/git/trees/" + encodeURIComponent(branch) + "?recursive=1",
      token,
      { signal: signal }
    ).then(function (treeData) {
      if (!treeData.truncated) {
        return (treeData.tree || []).filter(function (item) { return item.type === "blob"; });
      }
      var blobs = [];
      function walk(sha, prefix) {
        return apiFetch(
          "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) + "/git/trees/" + encodeURIComponent(sha),
          token,
          { signal: signal }
        ).then(function (sub) {
          var subdirs = [];
          var list = sub.tree || [];
          for (var i = 0; i < list.length; i++) {
            var entry = list[i];
            var fullPath = prefix ? prefix + "/" + entry.path : entry.path;
            if (entry.type === "blob") {
              blobs.push({ path: fullPath, sha: entry.sha, size: entry.size || 0 });
            } else if (entry.type === "tree") {
              subdirs.push({ sha: entry.sha, prefix: fullPath });
            }
          }
          if (onTreeProgress) onTreeProgress(blobs.length);
          var p = Promise.resolve();
          subdirs.forEach(function (dir) {
            p = p.then(function () { return walk(dir.sha, dir.prefix); });
          });
          return p;
        });
      }
      return walk(treeData.sha, "").then(function () { return blobs; });
    });
  }

  function downloadRepoZipViaApi(repoObj, token, signal, onProgress) {
    var owner = repoObj.owner;
    var repo = repoObj.name;
    var branch = repoObj.default_branch || "main";
    var rootPrefix = repo + "-" + branch + "/";

    onProgress({ phase: "tree", text: "파일 목록 조회 중..." });

    return collectTreeBlobs(owner, repo, branch, token, signal, function (count) {
      onProgress({ phase: "tree", text: "파일 목록 탐색 중 (" + count + "개)..." });
    }).then(function (blobs) {
      if (!blobs.length) {
        throw new Error("저장소에 다운로드할 파일이 없습니다.");
      }
      var totalFiles = blobs.length;
      var totalBytes = blobs.reduce(function (acc, b) { return acc + (b.size || 0); }, 0);
      var doneFiles = 0;
      var doneBytes = 0;
      var entries = new Array(totalFiles);
      var nextIndex = 0;

      onProgress({
        phase: "download",
        doneFiles: 0,
        totalFiles: totalFiles,
        text: "0 / " + totalFiles + " 파일 (0 B / " + formatSize(totalBytes) + ")",
      });

      function worker() {
        if (signal && signal.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        var idx = nextIndex++;
        if (idx >= totalFiles) return Promise.resolve();
        var blob = blobs[idx];
        var blobPath =
          "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(repo) +
          "/git/blobs/" + encodeURIComponent(blob.sha);

        return apiFetch(blobPath, token, {
          accept: "application/vnd.github.raw+json",
          raw: true,
          signal: signal,
        }).then(function (bytes) {
          entries[idx] = { path: rootPrefix + blob.path, bytes: bytes };
          doneFiles++;
          doneBytes += bytes.length;
          onProgress({
            phase: "download",
            doneFiles: doneFiles,
            totalFiles: totalFiles,
            text: doneFiles + " / " + totalFiles + " 파일 (" + formatSize(doneBytes) + " / " + formatSize(Math.max(totalBytes, doneBytes)) + ")",
          });
          return worker();
        });
      }

      var workers = [];
      var count = Math.min(MAX_CONCURRENCY, totalFiles);
      for (var w = 0; w < count; w++) workers.push(worker());

      return Promise.all(workers).then(function () {
        if (signal && signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        onProgress({ phase: "pack", doneFiles: totalFiles, totalFiles: totalFiles, text: "ZIP 패키징 중 (" + totalFiles + "개 파일)..." });
        return buildZipBlob(entries).then(function (zipBlob) {
          var filename = repo + "-" + branch + ".zip";
          triggerBlobDownload(zipBlob, filename);
          return { filename: filename, size: zipBlob.size, files: totalFiles };
        });
      });
    });
  }

  // --- App State ---
  var catalogEl = document.getElementById("initial-catalog");
  var initialCatalog = { owner: "tjrghks9612-sketch", repos: [] };
  if (catalogEl) {
    try { initialCatalog = JSON.parse(catalogEl.textContent || "{}"); } catch (_) {}
  }

  var state = {
    owner: initialCatalog.owner || "tjrghks9612-sketch",
    publicRepos: (initialCatalog.repos || []).slice(),
    repos: (initialCatalog.repos || []).slice(),
    token: "",
    connectedUser: "",
    filter: "all",
    sort: "updated",
    query: "",
    expanded: {},
    privateReleases: {},
    activeDownloads: {},
    downloadProgress: {},
  };

  // --- DOM Refs ---
  var elSpotlight = document.getElementById("spotlight-slot");
  var elFilterNav = document.getElementById("filter-nav");
  var elList = document.getElementById("repo-list");
  var elEmpty = document.getElementById("repo-empty");
  var elSearch = document.getElementById("search-input");
  var elResultMeta = document.getElementById("result-meta");
  var elSortGroup = document.getElementById("sort-group");
  var elThemeBtn = document.getElementById("theme-toggle-btn");
  var elThemeIcon = document.getElementById("theme-icon");
  var elVaultDot = document.getElementById("vault-dot");
  var elVaultState = document.getElementById("vault-state");
  var elVaultLocked = document.getElementById("vault-locked");
  var elVaultUnlocked = document.getElementById("vault-unlocked");
  var elVaultConnectedDesc = document.getElementById("vault-connected-desc");
  var elPatForm = document.getElementById("pat-form");
  var elPatInput = document.getElementById("pat-input");
  var elPatRemember = document.getElementById("pat-remember");
  var elPatSubmit = document.getElementById("pat-submit");
  var elPatError = document.getElementById("pat-error");
  var elPatRefresh = document.getElementById("pat-refresh-btn");
  var elPatLock = document.getElementById("pat-lock-btn");
  var elLiveStatus = document.getElementById("live-status");

  function announce(msg) {
    if (elLiveStatus) elLiveStatus.textContent = msg;
  }

  // --- Theme management ---
  function getEffectiveTheme() {
    var attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
    if (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
    return "light";
  }

  function syncThemeIcon() {
    if (!elThemeIcon) return;
    var isDark = getEffectiveTheme() === "dark";
    elThemeIcon.innerHTML = isDark ? ICON_SUN : ICON_MOON;
    if (elThemeBtn) {
      elThemeBtn.setAttribute("title", isDark ? "라이트 모드로 전환" : "다크 모드로 전환");
    }
  }

  if (elThemeBtn) {
    elThemeBtn.addEventListener("click", function () {
      var next = getEffectiveTheme() === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
      syncThemeIcon();
    });
  }
  syncThemeIcon();

  function showPatError(msg) {
    if (!elPatError) return;
    if (!msg) {
      elPatError.textContent = "";
      elPatError.hidden = true;
    } else {
      elPatError.textContent = msg;
      elPatError.hidden = false;
    }
  }

  function friendlyApiError(err) {
    if (!err) return "알 수 없는 오류가 발생했습니다.";
    if (err.name === "AbortError") return "다운로드가 취소되었습니다.";
    if (err.status === 401) return "토큰이 유효하지 않거나 만료되었습니다 (401).";
    if (err.status === 403) return "권한이 부족하거나 호출 한도에 도달했습니다 (403). Contents 읽기 권한을 확인하세요.";
    if (err.status === 404) return "저장소 또는 브랜치를 찾을 수 없습니다 (404).";
    return "api.github.com 연결에 실패했습니다. 사내망 차단 여부를 확인해 주세요.";
  }

  function mergeLiveRepos(liveList) {
    var publicMap = {};
    state.publicRepos.forEach(function (r) { publicMap[r.name] = r; });
    var selfPagesRepo = (state.owner + ".github.io").toLowerCase();
    var merged = [];
    liveList.forEach(function (raw) {
      if (raw.name.toLowerCase() === selfPagesRepo) return;
      var existing = publicMap[raw.name];
      var defaultBranch = raw.default_branch || "main";
      var pagesUrl = raw.has_pages ? "https://" + raw.owner.login + ".github.io/" + raw.name + "/" : null;
      merged.push({
        owner: raw.owner.login,
        name: raw.name,
        description: raw.description || "",
        language: raw.language || (existing ? existing.language : ""),
        private: !!raw.private,
        default_branch: defaultBranch,
        pushed_at: raw.pushed_at || "",
        pushed_date: formatKstDate(raw.pushed_at),
        has_pages: !!raw.has_pages,
        pages_url: pagesUrl,
        source_zip_url: raw.private
          ? null
          : "https://github.com/" + raw.owner.login + "/" + raw.name + "/archive/refs/heads/" + encodeURIComponent(defaultBranch) + ".zip",
        release: existing ? existing.release : null,
      });
    });
    state.repos = merged;
  }

  function connectWithToken(token, saveSession) {
    var clean = String(token || "").trim();
    if (!clean) {
      showPatError("GitHub PAT를 입력해 주세요.");
      return;
    }
    showPatError("");
    if (elPatSubmit) {
      elPatSubmit.disabled = true;
      elPatSubmit.textContent = "연결 중...";
    }

    apiFetch("/user", clean)
      .then(function (user) {
        return apiFetch("/user/repos?per_page=100&sort=pushed&affiliation=owner", clean).then(function (repos) {
          return { user: user, repos: repos };
        });
      })
      .then(function (res) {
        state.token = clean;
        state.connectedUser = res.user.login || state.owner;
        try {
          if (saveSession) sessionStorage.setItem(STORAGE_KEY, clean);
          else sessionStorage.removeItem(STORAGE_KEY);
        } catch (_) {}
        mergeLiveRepos(res.repos);
        if (elPatInput) elPatInput.value = "";
        updateAuthUi();
        renderAll();
        announce("비공개 저장소 목록을 불러왔습니다.");
      })
      .catch(function (err) {
        showPatError(friendlyApiError(err));
      })
      .finally(function () {
        if (elPatSubmit) {
          elPatSubmit.disabled = false;
          elPatSubmit.textContent = "토큰 연결";
        }
      });
  }

  function lockSession() {
    Object.keys(state.activeDownloads).forEach(function (k) {
      try { state.activeDownloads[k].abort(); } catch (_) {}
    });
    state.activeDownloads = {};
    state.downloadProgress = {};
    state.token = "";
    state.connectedUser = "";
    state.privateReleases = {};
    state.repos = state.publicRepos.slice();
    if (state.filter === "private") state.filter = "all";
    try { sessionStorage.removeItem(STORAGE_KEY); } catch (_) {}
    updateAuthUi();
    renderAll();
    announce("토큰을 삭제하고 공개 모드로 전환했습니다.");
  }

  function updateAuthUi() {
    var connected = !!state.token;
    if (elVaultDot) {
      elVaultDot.classList.toggle("status-dot--ok", connected);
    }
    if (elVaultState) {
      elVaultState.textContent = connected ? "연결됨" : "잠김";
      elVaultState.classList.toggle("vault-state--live", connected);
    }
    if (elVaultLocked) elVaultLocked.hidden = connected;
    if (elVaultUnlocked) elVaultUnlocked.hidden = !connected;
    if (connected && elVaultConnectedDesc) {
      var privCount = state.repos.filter(function (r) { return r.private; }).length;
      elVaultConnectedDesc.textContent =
        state.connectedUser + " 계정의 비공개 저장소 " + privCount + "개가 열려 있습니다.";
    }
  }

  function renderNav() {
    if (!elFilterNav) return;
    var allCount = state.repos.length;
    var relCount = state.repos.filter(function (r) { return r.release && r.release.assets && r.release.assets.length; }).length;
    var pubCount = state.repos.filter(function (r) { return !r.private; }).length;
    var privCount = state.repos.filter(function (r) { return r.private; }).length;

    var items = [
      { id: "all", label: "전체 프로젝트", icon: ICON_GRID, count: String(allCount) },
      { id: "releases", label: "릴리즈 배포", icon: ICON_PKG, count: String(relCount) },
      { id: "public", label: "공개 저장소", icon: ICON_GLOBE, count: String(pubCount) },
      { id: "private", label: "비공개 저장소", icon: ICON_LOCK, count: state.token ? String(privCount) : "잠김" },
    ];

    elFilterNav.innerHTML = items
      .map(function (it) {
        var active = state.filter === it.id ? " is-active" : "";
        return (
          '<button type="button" class="nav-item' + active + '" data-filter="' + it.id + '" role="tab" aria-selected="' + (active ? "true" : "false") + '">' +
          '<span class="nav-item-left">' + it.icon + "<span>" + it.label + "</span></span>" +
          '<span class="nav-count">' + it.count + "</span>" +
          "</button>"
        );
      })
      .join("");
  }

  // --- Featured Release Spotlight (Real Data Visual Moment) ---
  var SEG_COLORS = ["var(--bar-seg-1)", "var(--bar-seg-2)", "var(--bar-seg-3)", "var(--bar-seg-4)", "var(--bar-seg-5)"];

  function shortAssetLabel(name) {
    var m = name.match(/-v[\d.]+-(.+?)(?:-win-x64)?\.zip$/i);
    return m ? m[1] : name;
  }

  function renderSpotlight() {
    if (!elSpotlight) return;
    var candidates = state.repos.filter(function (r) {
      return !r.private && r.release && r.release.assets && r.release.assets.length;
    });
    if (!candidates.length || state.query.trim() || state.filter === "private") {
      elSpotlight.hidden = true;
      return;
    }

    candidates.sort(function (a, b) {
      return new Date(b.release.published_at || b.pushed_at || 0) - new Date(a.release.published_at || a.pushed_at || 0);
    });
    var repo = candidates[0];
    var rel = repo.release;
    var assets = rel.assets;
    var primary = assets[0];
    var totalBytes = assets.reduce(function (acc, a) { return acc + (a.size || 0); }, 0) || 1;

    var barHtml = assets
      .map(function (a, idx) {
        var pct = Math.max(2, Math.round(((a.size || 0) / totalBytes) * 100));
        var color = SEG_COLORS[Math.min(idx, SEG_COLORS.length - 1)];
        return '<span class="pack-seg" style="width:' + pct + "%;background:" + color + '" title="' + escapeHtml(a.name + " · " + a.size_label) + '"></span>';
      })
      .join("");

    var packRowsHtml = assets
      .map(function (a, idx) {
        var color = SEG_COLORS[Math.min(idx, SEG_COLORS.length - 1)];
        var url = escapeHtml(a.url);
        return (
          '<li class="pack-row">' +
          '<div class="pack-row-left">' +
          '<span class="pack-swatch" style="background:' + color + '" aria-hidden="true"></span>' +
          '<span class="pack-name" title="' + escapeHtml(a.name) + '">' + escapeHtml(shortAssetLabel(a.name)) + "</span>" +
          "</div>" +
          '<div class="pack-row-right">' +
          '<span class="pack-size">' + escapeHtml(a.size_label || formatSize(a.size)) + "</span>" +
          '<button type="button" class="btn-icon" data-copy-url="' + url + '" title="다운로드 주소 복사" aria-label="' + escapeHtml(a.name) + ' 주소 복사">' + ICON_COPY + ICON_CHECK + "</button>" +
          '<a class="btn btn--secondary btn--sm" href="' + url + '" download>' + ICON_DL + "<span>받기</span></a>" +
          "</div>" +
          "</li>"
        );
      })
      .join("");

    elSpotlight.hidden = false;
    elSpotlight.innerHTML =
      '<div class="spot-left">' +
      "<div>" +
      '<div class="spot-kicker"><span class="status-dot status-dot--ok" aria-hidden="true"></span><span>최신 릴리즈 배포</span></div>' +
      '<h2 class="spot-title">' + escapeHtml(repo.name) + "</h2>" +
      (repo.description ? '<p class="spot-desc">' + escapeHtml(repo.description) + "</p>" : "") +
      "</div>" +
      '<div class="spot-metrics">' +
      '<div class="metric"><span class="metric-val">' + escapeHtml(rel.tag) + '</span><span class="metric-label">최신 버전</span></div>' +
      '<div class="metric"><span class="metric-val">' + escapeHtml(primary.size_label || formatSize(primary.size)) + '</span><span class="metric-label">대표 패키지</span></div>' +
      '<div class="metric"><span class="metric-val">' + escapeHtml(rel.published_date || repo.pushed_date || "-") + '</span><span class="metric-label">배포 일자</span></div>' +
      "</div>" +
      '<div class="spot-actions">' +
      '<a class="btn btn--accent btn--lg" href="' + escapeHtml(primary.url) + '" download>' + ICON_DL + "<span>" + escapeHtml(shortAssetLabel(primary.name) === "Full" ? "전체 통합본 (Full) 다운로드" : shortAssetLabel(primary.name) + " 다운로드") + "</span></a>" +
      (repo.source_zip_url ? '<a class="btn btn--secondary btn--lg" href="' + escapeHtml(repo.source_zip_url) + '" download>소스 ZIP</a>' : "") +
      "</div>" +
      "</div>" +
      '<div class="spot-right">' +
      '<div class="pack-head"><strong>패키지 구성 (' + assets.length + '개)</strong><span class="meta-mono">합계 ' + escapeHtml(formatSize(totalBytes)) + "</span></div>" +
      '<div class="pack-bar" aria-hidden="true">' + barHtml + "</div>" +
      '<ul class="pack-list">' + packRowsHtml + "</ul>" +
      "</div>";
  }

  function getFilteredRepos() {
    var q = state.query.trim().toLowerCase();
    var list = state.repos.filter(function (r) {
      if (state.filter === "releases" && !(r.release && r.release.assets && r.release.assets.length)) return false;
      if (state.filter === "private" && !r.private) return false;
      if (state.filter === "public" && r.private) return false;
      if (q) {
        var hay = (r.name + " " + (r.description || "") + " " + (r.language || "") + " " + ((r.release && r.release.tag) || "")).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    list.sort(function (a, b) {
      if (state.sort === "name") {
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      }
      return new Date(b.pushed_at || 0) - new Date(a.pushed_at || 0);
    });
    return list;
  }

  function renderPublicReleasePanel(repo) {
    var rel = repo.release;
    if (!rel || !rel.assets || !rel.assets.length) return "";
    var maxSize = Math.max.apply(null, rel.assets.map(function (a) { return a.size || 1; })) || 1;
    var rows = rel.assets
      .map(function (asset) {
        var url = escapeHtml(asset.url);
        var label = escapeHtml(asset.name);
        var size = escapeHtml(asset.size_label || formatSize(asset.size));
        var pct = Math.max(3, Math.round(((asset.size || 0) / maxSize) * 100));
        return (
          '<li class="asset-item">' +
          '<div class="asset-left">' +
          '<span class="asset-name" title="' + label + '">' + label + "</span>" +
          '<div class="asset-meter" aria-hidden="true"><div class="asset-meter-fill" style="width:' + pct + '%"></div></div>' +
          "</div>" +
          '<span class="asset-right">' +
          '<span class="asset-size">' + size + "</span>" +
          '<button type="button" class="btn-icon" data-copy-url="' + url + '" title="다운로드 주소 복사" aria-label="' + label + ' 주소 복사">' +
          ICON_COPY + ICON_CHECK + "</button>" +
          '<a class="btn btn--secondary btn--sm" href="' + url + '" download>' + ICON_DL + "<span>받기</span></a>" +
          "</span>" +
          "</li>"
        );
      })
      .join("");
    return '<div class="drawer-panel"><ul class="asset-sublist">' + rows + "</ul></div>";
  }

  function buildPsReleaseCmd(repo, asset) {
    var apiUrl = API_BASE + "/repos/" + repo.owner + "/" + repo.name + "/releases/assets/" + asset.id;
    return (
      "$t = Read-Host 'GitHub PAT' -AsSecureString; " +
      "$p = [Net.NetworkCredential]::new('', $t).Password; " +
      "Invoke-WebRequest -Uri '" + apiUrl + "' " +
      "-Headers @{ Authorization = \"Bearer $p\"; Accept = 'application/octet-stream' } " +
      "-OutFile '" + asset.name.replace(/'/g, "''") + "'"
    );
  }

  function renderPrivateReleasePanel(repo) {
    var info = state.privateReleases[repo.name];
    if (!info) return "";
    if (info.loading) {
      return '<div class="drawer-panel"><p class="drawer-note">릴리즈 목록을 불러오는 중...</p></div>';
    }
    if (info.error) {
      return '<div class="drawer-panel"><p class="drawer-note drawer-note--err">' + escapeHtml(info.error) + "</p></div>";
    }
    if (!info.release || !info.release.assets || !info.release.assets.length) {
      return '<div class="drawer-panel"><p class="drawer-note">등록된 Release 첨부파일이 없습니다. 위의 <strong>소스 ZIP 생성</strong> 버튼으로 전체 소스를 바로 받으세요.</p></div>';
    }
    var rows = info.release.assets
      .map(function (asset) {
        var cmd = escapeHtml(buildPsReleaseCmd(repo, asset));
        return (
          '<li class="asset-item">' +
          '<div class="asset-left"><span class="asset-name" title="' + escapeHtml(asset.name) + '">' + escapeHtml(asset.name) + "</span></div>" +
          '<span class="asset-right">' +
          '<span class="asset-size">' + escapeHtml(formatSize(asset.size)) + "</span>" +
          '<button type="button" class="btn btn--secondary btn--sm" data-copy-text="' + cmd + '">PowerShell 명령 복사</button>' +
          "</span>" +
          "</li>"
        );
      })
      .join("");
    return (
      '<div class="drawer-panel">' +
      '<p class="drawer-note">최신 릴리즈 <code>' + escapeHtml(info.release.tag_name) + "</code> — 비공개 바이너리는 GitHub CORS 제한으로 PowerShell 명령으로 받을 수 있습니다.</p>" +
      '<ul class="asset-sublist">' + rows + "</ul>" +
      "</div>"
    );
  }

  function renderRepoRow(repo) {
    var isPrivate = !!repo.private;
    var hasRel = !!(repo.release && repo.release.assets && repo.release.assets.length);
    var isExpanded = !!state.expanded[repo.name];
    var nameEsc = escapeHtml(repo.name);
    var descEsc = escapeHtml(repo.description || "");
    var branchEsc = escapeHtml(repo.default_branch || "main");
    var dateEsc = escapeHtml(repo.pushed_date || "");

    var headMeta = "";
    if (isPrivate) {
      headMeta += '<span class="private-pill">비공개</span>';
    }
    if (hasRel) {
      headMeta += '<span class="tag-pill"><span class="status-dot status-dot--ok" aria-hidden="true"></span>' + escapeHtml(repo.release.tag) + "</span>";
    }
    headMeta += '<span class="meta-mono">' + branchEsc + "</span>";
    if (dateEsc) {
      headMeta += '<span class="meta-mono">' + dateEsc + "</span>";
    }

    var actions = "";
    if (isPrivate) {
      actions +=
        '<button type="button" class="btn btn--primary" data-api-zip="' + nameEsc + '">' +
        ICON_DL + "<span>소스 ZIP 생성</span></button>" +
        '<button type="button" class="btn btn--secondary" data-priv-rel="' + nameEsc + '" aria-expanded="' + (isExpanded ? "true" : "false") + '">' +
        "<span>릴리즈</span>" + ICON_CHEVRON + "</button>";
    } else if (hasRel) {
      var assets = repo.release.assets;
      if (assets.length === 1) {
        var single = assets[0];
        actions +=
          '<a class="btn btn--primary" href="' + escapeHtml(single.url) + '" download title="' + escapeHtml(single.name) + '">' +
          ICON_DL + "<span>릴리즈 (" + escapeHtml(single.size_label || formatSize(single.size)) + ")</span></a>";
      } else {
        actions +=
          '<button type="button" class="btn btn--primary" data-toggle-rel="' + nameEsc + '" aria-expanded="' + (isExpanded ? "true" : "false") + '">' +
          "<span>릴리즈 (" + assets.length + ")</span>" + ICON_CHEVRON + "</button>";
      }
      if (repo.source_zip_url) {
        actions += '<a class="btn btn--secondary" href="' + escapeHtml(repo.source_zip_url) + '" download>소스 ZIP</a>';
      }
      if (state.token) {
        actions += '<button type="button" class="btn btn--ghost" data-api-zip="' + nameEsc + '" title="api.github.com으로 소스 ZIP 즉석 생성">API ZIP</button>';
      }
      if (repo.pages_url) {
        actions += '<a class="btn-icon" href="' + escapeHtml(repo.pages_url) + '" target="_blank" rel="noopener" title="웹 앱 열기" aria-label="' + nameEsc + ' 웹 앱 열기">' + ICON_EXT + "</a>";
      }
    } else {
      if (repo.source_zip_url) {
        actions += '<a class="btn btn--primary" href="' + escapeHtml(repo.source_zip_url) + '" download>' + ICON_DL + "<span>소스 ZIP</span></a>";
      }
      if (state.token) {
        actions += '<button type="button" class="btn btn--secondary" data-api-zip="' + nameEsc + '" title="api.github.com으로 소스 ZIP 즉석 생성">API ZIP</button>';
      }
      if (repo.pages_url) {
        actions += '<a class="btn btn--secondary" href="' + escapeHtml(repo.pages_url) + '" target="_blank" rel="noopener"><span>웹 앱</span>' + ICON_EXT + "</a>";
      }
    }

    var drawerHtml = "";
    if (isExpanded) {
      drawerHtml = isPrivate ? renderPrivateReleasePanel(repo) : renderPublicReleasePanel(repo);
    }

    var prog = state.downloadProgress[repo.name];
    var progHtml = "";
    if (prog) {
      var barClass = prog.isError ? "progress-fill is-error" : prog.isDone ? "progress-fill is-done" : "progress-fill";
      var cancelHtml = (!prog.isDone && !prog.isError)
        ? '<button type="button" class="btn-link" data-cancel-zip="' + nameEsc + '">취소</button>'
        : "";
      progHtml =
        '<div class="progress-slot" data-progress-for="' + nameEsc + '">' +
        '<div class="progress-row">' +
        '<span class="progress-text' + (prog.isError ? " is-error" : "") + '">' + escapeHtml(prog.text) + "</span>" +
        cancelHtml +
        "</div>" +
        '<div class="progress-track"><div class="' + barClass + '" style="width:' + Math.max(0, Math.min(100, prog.pct)) + '%"></div></div>' +
        "</div>";
    } else {
      progHtml = '<div class="progress-slot" data-progress-for="' + nameEsc + '" hidden></div>';
    }

    return (
      '<li class="repo-row' + (isExpanded ? " is-open" : "") + '" data-repo-row="' + nameEsc + '">' +
      '<div class="row-main">' +
      '<div class="row-body">' +
      '<div class="row-head"><span class="row-title">' + nameEsc + "</span>" + headMeta + "</div>" +
      (descEsc ? '<p class="row-desc">' + descEsc + "</p>" : "") +
      "</div>" +
      '<div class="row-actions">' + actions + "</div>" +
      "</div>" +
      progHtml +
      drawerHtml +
      "</li>"
    );
  }

  function renderAll() {
    renderNav();
    renderSpotlight();
    var filtered = getFilteredRepos();
    if (elResultMeta) {
      elResultMeta.textContent = filtered.length + "개 저장소";
    }
    if (!elList || !elEmpty) return;
    if (!filtered.length) {
      elList.innerHTML = "";
      elEmpty.hidden = false;
      return;
    }
    elEmpty.hidden = true;
    elList.innerHTML = filtered.map(renderRepoRow).join("");
  }

  function findRepo(name) {
    for (var i = 0; i < state.repos.length; i++) {
      if (state.repos[i].name === name) return state.repos[i];
    }
    return null;
  }

  function startApiZipDownload(repoName) {
    var repo = findRepo(repoName);
    if (!repo || state.activeDownloads[repoName]) return;

    var sel = escapeSel(repoName);
    var controller = typeof AbortController === "function" ? new AbortController() : { signal: undefined, abort: function () {} };
    state.activeDownloads[repoName] = controller;

    function setBtnDisabled(disabled) {
      var btn = document.querySelector('[data-api-zip="' + sel + '"]');
      if (btn) btn.disabled = disabled;
    }

    function updateProgress(pct, text, isError, isDone) {
      state.downloadProgress[repoName] = { pct: pct, text: text, isError: isError, isDone: isDone };
      var slot = document.querySelector('[data-progress-for="' + sel + '"]');
      if (!slot) return;
      slot.hidden = false;
      var barClass = isError ? "progress-fill is-error" : isDone ? "progress-fill is-done" : "progress-fill";
      var cancelHtml = (!isDone && !isError)
        ? '<button type="button" class="btn-link" data-cancel-zip="' + escapeHtml(repoName) + '">취소</button>'
        : "";
      slot.innerHTML =
        '<div class="progress-row">' +
        '<span class="progress-text' + (isError ? " is-error" : "") + '">' + escapeHtml(text) + "</span>" +
        cancelHtml +
        "</div>" +
        '<div class="progress-track"><div class="' + barClass + '" style="width:' + Math.max(0, Math.min(100, pct)) + '%"></div></div>';
    }

    setBtnDisabled(true);
    updateProgress(5, "파일 목록 조회 중...", false, false);

    downloadRepoZipViaApi(repo, state.token, controller.signal, function (p) {
      var pct = 10;
      if (p.phase === "download" && p.totalFiles) pct = 10 + Math.round((p.doneFiles / p.totalFiles) * 80);
      else if (p.phase === "pack") pct = 94;
      updateProgress(pct, p.text, false, false);
    })
      .then(function (result) {
        updateProgress(100, result.filename + " 다운로드 시작 (" + result.files + "개 파일, " + formatSize(result.size) + ")", false, true);
        announce(result.filename + " 다운로드를 시작했습니다.");
      })
      .catch(function (err) {
        updateProgress(100, friendlyApiError(err), true, false);
      })
      .finally(function () {
        delete state.activeDownloads[repoName];
        setBtnDisabled(false);
      });
  }

  function loadPrivateReleases(repoName) {
    var repo = findRepo(repoName);
    if (!repo || !state.token) return;
    if (state.expanded[repoName]) {
      delete state.expanded[repoName];
      renderAll();
      return;
    }
    state.expanded[repoName] = true;
    if (state.privateReleases[repoName] && !state.privateReleases[repoName].error) {
      renderAll();
      return;
    }
    state.privateReleases[repoName] = { loading: true };
    renderAll();

    apiFetch(
      "/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.name) + "/releases?per_page=10",
      state.token
    )
      .then(function (rels) {
        var picked = null;
        for (var i = 0; i < rels.length; i++) {
          if (!rels[i].draft && !rels[i].prerelease && rels[i].assets && rels[i].assets.length) {
            picked = rels[i];
            break;
          }
        }
        state.privateReleases[repoName] = { loading: false, release: picked };
        renderAll();
      })
      .catch(function (err) {
        state.privateReleases[repoName] = { loading: false, error: friendlyApiError(err) };
        renderAll();
      });
  }

  // --- Event wiring ---
  if (elSearch) {
    elSearch.addEventListener("input", function () {
      state.query = elSearch.value;
      renderAll();
    });
  }

  if (elFilterNav) {
    elFilterNav.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-filter]");
      if (!btn) return;
      var next = btn.getAttribute("data-filter");
      if (next === "private" && !state.token) {
        if (elPatInput) elPatInput.focus();
        announce("비공개 저장소를 보려면 좌측에서 PAT를 연결하세요.");
        return;
      }
      state.filter = next;
      renderAll();
    });
  }

  if (elSortGroup) {
    elSortGroup.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-sort]");
      if (!btn) return;
      state.sort = btn.getAttribute("data-sort");
      var allBtns = elSortGroup.querySelectorAll(".sort-btn");
      for (var i = 0; i < allBtns.length; i++) {
        allBtns[i].classList.toggle("is-active", allBtns[i] === btn);
      }
      renderAll();
    });
  }

  if (elPatForm) {
    elPatForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      connectWithToken(elPatInput ? elPatInput.value : "", !!(elPatRemember && elPatRemember.checked));
    });
  }

  if (elPatRefresh) {
    elPatRefresh.addEventListener("click", function () {
      if (state.token) {
        var keep = false;
        try { keep = !!sessionStorage.getItem(STORAGE_KEY); } catch (_) {}
        connectWithToken(state.token, keep);
      }
    });
  }

  if (elPatLock) {
    elPatLock.addEventListener("click", lockSession);
  }

  // Keyboard shortcuts: '/' focuses search, 'Esc' clears search
  document.addEventListener("keydown", function (ev) {
    var tag = (ev.target && ev.target.tagName || "").toLowerCase();
    var isInput = tag === "input" || tag === "textarea" || tag === "select";
    if (ev.key === "/" && !isInput && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      if (elSearch) elSearch.focus();
    } else if (ev.key === "Escape") {
      if (state.query) {
        state.query = "";
        if (elSearch) elSearch.value = "";
        renderAll();
      }
      if (elSearch && document.activeElement === elSearch) {
        elSearch.blur();
      }
    }
  });

  function handleActionClick(ev) {
    var cancelBtn = ev.target.closest("[data-cancel-zip]");
    if (cancelBtn) {
      var cName = cancelBtn.getAttribute("data-cancel-zip");
      if (state.activeDownloads[cName]) state.activeDownloads[cName].abort();
      return;
    }

    var zipBtn = ev.target.closest("[data-api-zip]");
    if (zipBtn) {
      startApiZipDownload(zipBtn.getAttribute("data-api-zip"));
      return;
    }

    var relToggle = ev.target.closest("[data-toggle-rel]");
    if (relToggle) {
      var rName = relToggle.getAttribute("data-toggle-rel");
      if (state.expanded[rName]) delete state.expanded[rName];
      else state.expanded[rName] = true;
      renderAll();
      return;
    }

    var privRelBtn = ev.target.closest("[data-priv-rel]");
    if (privRelBtn) {
      loadPrivateReleases(privRelBtn.getAttribute("data-priv-rel"));
      return;
    }

    var copyUrlBtn = ev.target.closest("[data-copy-url]");
    if (copyUrlBtn) {
      var url = copyUrlBtn.getAttribute("data-copy-url");
      copyText(url).then(function () {
        copyUrlBtn.classList.add("is-copied");
        announce("다운로드 주소를 복사했습니다.");
        clearTimeout(copyUrlBtn._t);
        copyUrlBtn._t = setTimeout(function () {
          copyUrlBtn.classList.remove("is-copied");
        }, 1500);
      });
      return;
    }

    var copyTextBtn = ev.target.closest("[data-copy-text]");
    if (copyTextBtn) {
      var txt = copyTextBtn.getAttribute("data-copy-text");
      var orig = copyTextBtn.textContent;
      copyText(txt).then(function () {
        copyTextBtn.textContent = "복사됨";
        announce("PowerShell 명령을 복사했습니다.");
        clearTimeout(copyTextBtn._t);
        copyTextBtn._t = setTimeout(function () {
          copyTextBtn.textContent = orig;
        }, 1600);
      });
    }
  }

  if (elList) elList.addEventListener("click", handleActionClick);
  if (elSpotlight) elSpotlight.addEventListener("click", handleActionClick);

  updateAuthUi();
  renderAll();

  try {
    var saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) connectWithToken(saved, true);
  } catch (_) {}
})();
