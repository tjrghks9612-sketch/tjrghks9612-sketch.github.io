/* Zero-dependency GitHub Projects Download Hub runtime + pure-JS PKZIP writer */
(function () {
  "use strict";

  var STORAGE_KEY = "gh_hub_pat_session";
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

  /**
   * Build a standard PKZIP 2.0 archive (UTF-8 filenames + optional deflate-raw).
   * entries: Array<{ path: string, bytes: Uint8Array }>
   */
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

        // Local file header (30 bytes + filename)
        var lfh = new ArrayBuffer(30);
        var lv = new DataView(lfh);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);          // version needed: 2.0
        lv.setUint16(6, 0x0800, true);      // UTF-8 filename flag
        lv.setUint16(8, it.method, true);   // 0=store, 8=deflate
        lv.setUint16(10, now.dosTime, true);
        lv.setUint16(12, now.dosDate, true);
        lv.setUint32(14, it.crc, true);
        lv.setUint32(18, it.compressedSize, true);
        lv.setUint32(22, it.uncompressedSize, true);
        lv.setUint16(26, nameLen, true);
        lv.setUint16(28, 0, true);

        localParts.push(new Uint8Array(lfh), it.nameBytes, it.data);

        // Central directory header (46 bytes + filename)
        var cdh = new ArrayBuffer(46);
        var cv = new DataView(cdh);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);          // version made by
        cv.setUint16(6, 20, true);          // version needed
        cv.setUint16(8, 0x0800, true);      // UTF-8 filename flag
        cv.setUint16(10, it.method, true);
        cv.setUint16(12, now.dosTime, true);
        cv.setUint16(14, now.dosDate, true);
        cv.setUint32(16, it.crc, true);
        cv.setUint32(20, it.compressedSize, true);
        cv.setUint32(24, it.uncompressedSize, true);
        cv.setUint16(28, nameLen, true);
        cv.setUint16(30, 0, true);          // extra len
        cv.setUint16(32, 0, true);          // comment len
        cv.setUint16(34, 0, true);          // disk number
        cv.setUint16(36, 0, true);          // internal attr
        cv.setUint32(38, 0, true);          // external attr
        cv.setUint32(42, offset, true);     // local header offset

        centralParts.push(new Uint8Array(cdh), it.nameBytes);
        offset += 30 + nameLen + it.compressedSize;
        centralSize += 46 + nameLen;
      }

      // End of central directory (22 bytes)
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

  // Expose ZIP builder for automated integrity tests in Node/headless browsers
  if (typeof window !== "undefined") {
    window.__hubBuildZipBlob = buildZipBlob;
  }

  // If loaded in non-DOM test environment, stop before DOM wiring
  if (typeof document === "undefined") {
    return;
  }

  // --- Utility helpers ---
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

  // --- GitHub API helpers (CORS-safe headers only) ---
  function apiFetch(pathOrUrl, token, options) {
    var opts = options || {};
    var url = pathOrUrl.indexOf("https://") === 0 ? pathOrUrl : API_BASE + pathOrUrl;
    var headers = {
      Accept: opts.accept || "application/vnd.github+json",
    };
    if (token) {
      headers.Authorization = "Bearer " + token;
    }
    return fetch(url, {
      method: "GET",
      headers: headers,
      signal: opts.signal,
    }).then(function (resp) {
      if (!resp.ok) {
        return resp
          .text()
          .catch(function () {
            return "";
          })
          .then(function (body) {
            var err = new Error("HTTP " + resp.status);
            err.status = resp.status;
            err.body = body;
            throw err;
          });
      }
      if (opts.raw) {
        return resp.arrayBuffer().then(function (ab) {
          return new Uint8Array(ab);
        });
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
        return (treeData.tree || []).filter(function (item) {
          return item.type === "blob";
        });
      }
      // Fallback for very large trees: walk subtrees non-recursively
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
            p = p.then(function () {
              return walk(dir.sha, dir.prefix);
            });
          });
          return p;
        });
      }
      return walk(treeData.sha, "").then(function () {
        return blobs;
      });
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
      var totalBytes = blobs.reduce(function (acc, b) {
        return acc + (b.size || 0);
      }, 0);
      var doneFiles = 0;
      var doneBytes = 0;
      var entries = new Array(totalFiles);
      var nextIndex = 0;

      onProgress({
        phase: "download",
        doneFiles: 0,
        totalFiles: totalFiles,
        doneBytes: 0,
        totalBytes: totalBytes,
        text: "0 / " + totalFiles + " 파일 (0 B / " + formatSize(totalBytes) + ")",
      });

      function worker() {
        if (signal && signal.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        var idx = nextIndex++;
        if (idx >= totalFiles) {
          return Promise.resolve();
        }
        var blob = blobs[idx];
        var blobPath =
          "/repos/" +
          encodeURIComponent(owner) +
          "/" +
          encodeURIComponent(repo) +
          "/git/blobs/" +
          encodeURIComponent(blob.sha);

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
            doneBytes: doneBytes,
            totalBytes: Math.max(totalBytes, doneBytes),
            text:
              doneFiles +
              " / " +
              totalFiles +
              " 파일 (" +
              formatSize(doneBytes) +
              " / " +
              formatSize(Math.max(totalBytes, doneBytes)) +
              ")",
          });
          return worker();
        });
      }

      var workers = [];
      var count = Math.min(MAX_CONCURRENCY, totalFiles);
      for (var w = 0; w < count; w++) {
        workers.push(worker());
      }

      return Promise.all(workers).then(function () {
        if (signal && signal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        onProgress({
          phase: "pack",
          doneFiles: totalFiles,
          totalFiles: totalFiles,
          text: "ZIP 압축 패키징 중 (" + totalFiles + "개 파일)...",
        });
        return buildZipBlob(entries).then(function (zipBlob) {
          var filename = repo + "-" + branch + ".zip";
          triggerBlobDownload(zipBlob, filename);
          return { filename: filename, size: zipBlob.size, files: totalFiles };
        });
      });
    });
  }

  // --- Icons ---
  var ICON_DL =
    '<svg class="icon" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 2.5v7.5"/><path d="M4.75 7.25 8 10.5l3.25-3.25"/><path d="M2.75 13h10.5"/></svg>';
  var ICON_COPY =
    '<svg class="icon icon-copy" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5"/></svg>';
  var ICON_CHECK =
    '<svg class="icon icon-check" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3.25 8.5 6.5 11.75 12.75 4.75"/></svg>';
  var ICON_CHEVRON =
    '<svg class="icon icon-chevron" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4.5 6.25 8 9.75l3.5-3.5"/></svg>';
  var ICON_EXT =
    '<svg class="icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M6.5 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5A1.25 1.25 0 0 0 3.75 13.5h7.5a1.25 1.25 0 0 0 1.25-1.25V9.5"/>' +
    '<path d="M9.5 2.5h4v4"/><path d="M7.5 8.5l6-6"/></svg>';

  // --- Application state ---
  var catalogEl = document.getElementById("initial-catalog");
  var initialCatalog = { owner: "", repos: [] };
  if (catalogEl) {
    try {
      initialCatalog = JSON.parse(catalogEl.textContent || "{}");
    } catch (_) {
      initialCatalog = { owner: "", repos: [] };
    }
  }

  var state = {
    owner: initialCatalog.owner || "tjrghks9612-sketch",
    publicRepos: (initialCatalog.repos || []).slice(),
    repos: (initialCatalog.repos || []).slice(),
    token: "",
    connectedUser: "",
    filter: "all",
    query: "",
    expanded: {},
    privateReleases: {},
    activeDownloads: {},
    downloadProgress: {},
  };

  // --- DOM references ---
  var elList = document.getElementById("repo-list");
  var elEmpty = document.getElementById("repo-empty");
  var elSearch = document.getElementById("search-input");
  var elTabs = document.getElementById("filter-tabs");
  var elPatToggle = document.getElementById("pat-toggle-btn");
  var elPatDrawer = document.getElementById("pat-drawer");
  var elPatForm = document.getElementById("pat-form");
  var elPatInput = document.getElementById("pat-input");
  var elPatRemember = document.getElementById("pat-remember");
  var elPatSubmit = document.getElementById("pat-submit");
  var elPatError = document.getElementById("pat-error");
  var elPatConnected = document.getElementById("pat-connected");
  var elPatConnectedLabel = document.getElementById("pat-connected-label");
  var elPatRefresh = document.getElementById("pat-refresh-btn");
  var elPatLock = document.getElementById("pat-lock-btn");
  var elLiveStatus = document.getElementById("live-status");

  function announce(msg) {
    if (elLiveStatus) elLiveStatus.textContent = msg;
  }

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
    if (err.status === 401) return "토큰이 유효하지 않거나 만료되었습니다 (HTTP 401).";
    if (err.status === 403) return "권한이 부족하거나 API 호출 한도에 도달했습니다 (HTTP 403). Contents: Read-only 권한을 확인하세요.";
    if (err.status === 404) return "레포지토리 또는 브랜치를 찾을 수 없습니다 (HTTP 404). 토큰의 레포 접근 범위를 확인하세요.";
    return "api.github.com 연결에 실패했습니다. 사내망에서 api.github.com이 차단되었을 수 있습니다. (" + (err.message || "Network error") + ")";
  }

  function mergeLiveRepos(liveList) {
    var publicMap = {};
    state.publicRepos.forEach(function (r) {
      publicMap[r.name] = r;
    });
    var selfPagesRepo = (state.owner + ".github.io").toLowerCase();
    var merged = [];
    liveList.forEach(function (raw) {
      if (raw.name.toLowerCase() === selfPagesRepo) return;
      var existing = publicMap[raw.name];
      var defaultBranch = raw.default_branch || "main";
      var pagesUrl = raw.has_pages
        ? "https://" + raw.owner.login + ".github.io/" + raw.name + "/"
        : null;
      merged.push({
        owner: raw.owner.login,
        name: raw.name,
        description: raw.description || "",
        private: !!raw.private,
        default_branch: defaultBranch,
        pushed_at: raw.pushed_at || "",
        pushed_date: formatKstDate(raw.pushed_at),
        has_pages: !!raw.has_pages,
        pages_url: pagesUrl,
        source_zip_url: raw.private
          ? null
          : "https://github.com/" +
            raw.owner.login +
            "/" +
            raw.name +
            "/archive/refs/heads/" +
            encodeURIComponent(defaultBranch) +
            ".zip",
        release: existing ? existing.release : null,
      });
    });
    state.repos = merged;
  }

  function connectWithToken(token, saveSession) {
    var clean = String(token || "").trim();
    if (!clean) {
      showPatError("GitHub Personal Access Token을 입력해 주세요.");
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
        if (saveSession) {
          try {
            sessionStorage.setItem(STORAGE_KEY, clean);
          } catch (_) {}
        } else {
          try {
            sessionStorage.removeItem(STORAGE_KEY);
          } catch (_) {}
        }
        mergeLiveRepos(res.repos);
        if (elPatInput) elPatInput.value = "";
        if (elPatDrawer) elPatDrawer.hidden = true;
        updateAuthUi();
        renderAll();
        announce("비공개 레포지토리를 불러왔습니다.");
      })
      .catch(function (err) {
        showPatError(friendlyApiError(err));
      })
      .finally(function () {
        if (elPatSubmit) {
          elPatSubmit.disabled = false;
          elPatSubmit.textContent = "연결";
        }
      });
  }

  function lockSession() {
    Object.keys(state.activeDownloads).forEach(function (k) {
      try {
        state.activeDownloads[k].abort();
      } catch (_) {}
    });
    state.activeDownloads = {};
    state.downloadProgress = {};
    state.token = "";
    state.connectedUser = "";
    state.privateReleases = {};
    state.repos = state.publicRepos.slice();
    if (state.filter === "private") state.filter = "all";
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch (_) {}
    updateAuthUi();
    renderAll();
    announce("토큰을 삭제하고 공개 모드로 전환했습니다.");
  }

  function updateAuthUi() {
    var connected = !!state.token;
    if (elPatToggle) elPatToggle.hidden = connected;
    if (elPatConnected) elPatConnected.hidden = !connected;
    if (connected && elPatConnectedLabel) {
      var privCount = state.repos.filter(function (r) {
        return r.private;
      }).length;
      elPatConnectedLabel.textContent = "비공개 연결됨 (" + privCount + ")";
    }
    renderFilterTabs();
  }

  function renderFilterTabs() {
    if (!elTabs) return;
    var allCount = state.repos.length;
    var relCount = state.repos.filter(function (r) {
      return r.release && r.release.assets && r.release.assets.length > 0;
    }).length;
    var pubCount = state.repos.filter(function (r) {
      return !r.private;
    }).length;
    var privCount = state.repos.filter(function (r) {
      return r.private;
    }).length;

    var tabs = [
      { id: "all", label: "전체", count: allCount },
      { id: "releases", label: "릴리즈", count: relCount },
    ];
    if (state.token) {
      tabs.push({ id: "private", label: "비공개", count: privCount });
      tabs.push({ id: "public", label: "공개", count: pubCount });
    }

    elTabs.innerHTML = tabs
      .map(function (t) {
        var active = state.filter === t.id ? " is-active" : "";
        return (
          '<button type="button" class="tab-btn' +
          active +
          '" data-filter="' +
          t.id +
          '">' +
          t.label +
          ' <span class="tab-count">' +
          t.count +
          "</span></button>"
        );
      })
      .join("");
  }

  function getFilteredRepos() {
    var q = state.query.trim().toLowerCase();
    return state.repos.filter(function (r) {
      if (state.filter === "releases" && !(r.release && r.release.assets && r.release.assets.length)) {
        return false;
      }
      if (state.filter === "private" && !r.private) return false;
      if (state.filter === "public" && r.private) return false;
      if (q) {
        var hay = (r.name + " " + (r.description || "") + " " + ((r.release && r.release.tag) || "")).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
  }

  function renderPublicReleasePanel(repo) {
    var rel = repo.release;
    if (!rel || !rel.assets || !rel.assets.length) return "";
    var rows = rel.assets
      .map(function (asset) {
        var url = escapeHtml(asset.url);
        var label = escapeHtml(asset.name);
        var size = escapeHtml(asset.size_label || formatSize(asset.size));
        return (
          '<li class="asset-item">' +
          '<span class="asset-name" title="' + label + '">' + label + "</span>" +
          '<span class="asset-right">' +
          '<span class="asset-size">' + size + "</span>" +
          '<button type="button" class="btn-icon btn-icon--sm" data-copy-url="' + url + '" title="다운로드 주소 복사" aria-label="' + label + ' 주소 복사">' +
          ICON_COPY + ICON_CHECK +
          "</button>" +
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
      return '<div class="drawer-panel"><p class="drawer-note">등록된 GitHub Release 첨부파일이 없습니다. 위의 <strong>소스 ZIP 생성</strong> 버튼을 이용하세요.</p></div>';
    }
    var rows = info.release.assets
      .map(function (asset) {
        var cmd = escapeHtml(buildPsReleaseCmd(repo, asset));
        return (
          '<li class="asset-item">' +
          '<span class="asset-name" title="' + escapeHtml(asset.name) + '">' + escapeHtml(asset.name) + "</span>" +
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
      '<p class="drawer-note">최신 릴리즈 <code>' + escapeHtml(info.release.tag_name) + '</code> — 비공개 릴리즈 바이너리는 GitHub CORS 제한으로 브라우저 직접 다운로드가 불가해 PowerShell 명령으로 받을 수 있습니다.</p>' +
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

    var badges = "";
    if (isPrivate) {
      badges += '<span class="pill pill--private">비공개</span>';
    }
    if (hasRel) {
      badges += '<span class="pill pill--tag"><span class="dot-live" aria-hidden="true"></span>' + escapeHtml(repo.release.tag) + "</span>";
    }
    badges += '<span class="pill pill--branch">' + branchEsc + "</span>";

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
        actions +=
          '<a class="btn btn--secondary" href="' + escapeHtml(repo.source_zip_url) + '" download title="기본 브랜치 전체 소스 ZIP">소스 ZIP</a>';
      }
      if (state.token) {
        actions +=
          '<button type="button" class="btn btn--ghost" data-api-zip="' + nameEsc + '" title="api.github.com으로 소스 ZIP 즉석 생성">API ZIP</button>';
      }
      if (repo.pages_url) {
        actions +=
          '<a class="btn-icon" href="' + escapeHtml(repo.pages_url) + '" target="_blank" rel="noopener" title="Pages 페이지 열기" aria-label="' + nameEsc + ' Pages 열기">' + ICON_EXT + "</a>";
      }
    } else {
      if (repo.source_zip_url) {
        actions +=
          '<a class="btn btn--primary" href="' + escapeHtml(repo.source_zip_url) + '" download>' +
          ICON_DL + "<span>소스 ZIP</span></a>";
      }
      if (state.token) {
        actions +=
          '<button type="button" class="btn btn--secondary" data-api-zip="' + nameEsc + '" title="api.github.com으로 소스 ZIP 즉석 생성">API ZIP</button>';
      }
      if (repo.pages_url) {
        actions +=
          '<a class="btn btn--secondary" href="' + escapeHtml(repo.pages_url) + '" target="_blank" rel="noopener"><span>웹 앱</span>' + ICON_EXT + "</a>";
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
      '<li class="repo-item' + (isExpanded ? " is-open" : "") + '" data-repo-row="' + nameEsc + '">' +
      '<div class="repo-main">' +
      '<div class="repo-info">' +
      '<div class="repo-heading">' +
      '<span class="repo-name">' + nameEsc + "</span>" +
      badges +
      "</div>" +
      (descEsc ? '<p class="repo-desc">' + descEsc + "</p>" : "") +
      (dateEsc ? '<p class="repo-meta">최근 업데이트 ' + dateEsc + "</p>" : "") +
      "</div>" +
      '<div class="repo-actions">' + actions + "</div>" +
      "</div>" +
      progHtml +
      drawerHtml +
      "</li>"
    );
  }

  function renderAll() {
    renderFilterTabs();
    var filtered = getFilteredRepos();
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
    if (!repo) return;
    if (state.activeDownloads[repoName]) return;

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
      if (p.phase === "download" && p.totalFiles) {
        pct = 10 + Math.round((p.doneFiles / p.totalFiles) * 80);
      } else if (p.phase === "pack") {
        pct = 94;
      }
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

  if (elTabs) {
    elTabs.addEventListener("click", function (ev) {
      var btn = ev.target.closest("[data-filter]");
      if (!btn) return;
      state.filter = btn.getAttribute("data-filter");
      renderAll();
    });
  }

  if (elPatToggle && elPatDrawer) {
    elPatToggle.addEventListener("click", function () {
      elPatDrawer.hidden = !elPatDrawer.hidden;
      showPatError("");
      if (!elPatDrawer.hidden && elPatInput) {
        elPatInput.focus();
      }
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
        try {
          keep = !!sessionStorage.getItem(STORAGE_KEY);
        } catch (_) {}
        connectWithToken(state.token, keep);
      }
    });
  }

  if (elPatLock) {
    elPatLock.addEventListener("click", lockSession);
  }

  if (elList) {
    elList.addEventListener("click", function (ev) {
      var cancelBtn = ev.target.closest("[data-cancel-zip]");
      if (cancelBtn) {
        var cName = cancelBtn.getAttribute("data-cancel-zip");
        if (state.activeDownloads[cName]) {
          state.activeDownloads[cName].abort();
        }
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
        if (state.expanded[rName]) {
          delete state.expanded[rName];
        } else {
          state.expanded[rName] = true;
        }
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
    });
  }

  // Initial render (and auto-restore sessionStorage PAT if user opted in)
  updateAuthUi();
  renderAll();

  try {
    var saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) {
      connectWithToken(saved, true);
    }
  } catch (_) {}
})();
