/* Ultra-minimal GitHub Projects Command-Palette Downloader + pure-JS PKZIP writer */
(function () {
  "use strict";

  var STORAGE_KEY = "gh_hub_pat_session";
  var THEME_KEY = "hub_theme";
  var API_BASE = "https://api.github.com";
  var MAX_CONCURRENCY = 8;

  // --- IEEE 802.3 CRC-32 ---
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
      .then(function () { return writer.close(); })
      .then(function () { return readPromise; })
      .then(function (buf) { return new Uint8Array(buf); });
  }

  function encodeUtf8(str) {
    if (typeof TextEncoder === "function") return new TextEncoder().encode(str);
    var out = [];
    for (var i = 0; i < str.length; i++) {
      var cp = str.charCodeAt(i);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return new Uint8Array(out);
  }

  function buildZipBlob(entries) {
    if (entries.length > 65535) {
      return Promise.reject(new Error("파일 수가 65,535개를 초과하여 브라우저 ZIP으로 묶을 수 없습니다."));
    }
    var now = toDosDateTime(new Date());
    var useDeflate = canDeflateRaw();

    return Promise.all(
      entries.map(function (entry) {
        var nameBytes = encodeUtf8(entry.path.replace(/^\/+/, ""));
        var raw = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
        var checksum = crc32(raw);

        if (useDeflate && raw.length >= 64 && !ALREADY_COMPRESSED_RE.test(entry.path)) {
          return deflateRaw(raw)
            .then(function (compressed) {
              if (compressed.length < raw.length) {
                return { nameBytes: nameBytes, data: compressed, uncompressedSize: raw.length, compressedSize: compressed.length, crc: checksum, method: 8 };
              }
              return { nameBytes: nameBytes, data: raw, uncompressedSize: raw.length, compressedSize: raw.length, crc: checksum, method: 0 };
            })
            .catch(function () {
              return { nameBytes: nameBytes, data: raw, uncompressedSize: raw.length, compressedSize: raw.length, crc: checksum, method: 0 };
            });
        }
        return Promise.resolve({ nameBytes: nameBytes, data: raw, uncompressedSize: raw.length, compressedSize: raw.length, crc: checksum, method: 0 });
      })
    ).then(function (items) {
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

      return new Blob(localParts.concat(centralParts, [new Uint8Array(eocd)]), { type: "application/zip" });
    });
  }

  if (typeof window !== "undefined") window.__hubBuildZipBlob = buildZipBlob;
  if (typeof document === "undefined") return;

  // --- Utilities ---
  function escapeHtml(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatSize(bytes) {
    if (bytes == null || isNaN(bytes)) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
  }

  function shortAssetName(name) {
    var m = name.match(/-v[\d.]+-(.+?)(?:-win-x64)?\.zip$/i);
    return m ? m[1] : name;
  }

  function triggerBlobDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  }

  // --- Icons ---
  var ICON_CHEV =
    '<svg class="icon icon-chev" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M4.5 6.25 8 9.75l3.5-3.5"/></svg>';
  var ICON_LOCK_SM =
    '<svg class="icon row-lock" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="3.25" y="7.25" width="9.5" height="6.5" rx="1.5"/><path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2"/></svg>';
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
      if (opts.raw) return resp.arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
      return resp.json();
    });
  }

  function collectTreeBlobs(owner, repo, branch, token, signal) {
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
            if (entry.type === "blob") blobs.push({ path: fullPath, sha: entry.sha, size: entry.size || 0 });
            else if (entry.type === "tree") subdirs.push({ sha: entry.sha, prefix: fullPath });
          }
          var p = Promise.resolve();
          subdirs.forEach(function (dir) { p = p.then(function () { return walk(dir.sha, dir.prefix); }); });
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

    onProgress({ pct: 6, label: "조회 중" });

    return collectTreeBlobs(owner, repo, branch, token, signal).then(function (blobs) {
      if (!blobs.length) throw new Error("다운로드할 파일이 없습니다.");
      var totalFiles = blobs.length;
      var doneFiles = 0;
      var entries = new Array(totalFiles);
      var nextIndex = 0;

      onProgress({ pct: 10, label: "0/" + totalFiles });

      function worker() {
        if (signal && signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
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
          onProgress({
            pct: 10 + Math.round((doneFiles / totalFiles) * 82),
            label: doneFiles + "/" + totalFiles,
          });
          return worker();
        });
      }

      var workers = [];
      var count = Math.min(MAX_CONCURRENCY, totalFiles);
      for (var w = 0; w < count; w++) workers.push(worker());

      return Promise.all(workers).then(function () {
        if (signal && signal.aborted) throw new DOMException("Aborted", "AbortError");
        onProgress({ pct: 95, label: "압축 중" });
        return buildZipBlob(entries).then(function (zipBlob) {
          var filename = repo + "-" + branch + ".zip";
          triggerBlobDownload(zipBlob, filename);
          return { filename: filename, size: zipBlob.size };
        });
      });
    });
  }

  // --- State ---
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
    query: "",
    selectedIdx: 0,
    expanded: {},
    activeDownloads: {},
    rowStatus: {},
  };

  // --- DOM Refs ---
  var elList = document.getElementById("repo-list");
  var elEmpty = document.getElementById("repo-empty");
  var elSearch = document.getElementById("search-input");
  var elCount = document.getElementById("search-count");
  var elPatBtn = document.getElementById("pat-btn");
  var elPatDot = document.getElementById("pat-dot");
  var elPatBtnLabel = document.getElementById("pat-btn-label");
  var elPatBar = document.getElementById("pat-bar");
  var elPatForm = document.getElementById("pat-form");
  var elPatInput = document.getElementById("pat-input");
  var elPatRemember = document.getElementById("pat-remember");
  var elPatSubmit = document.getElementById("pat-submit");
  var elPatLockBtn = document.getElementById("pat-lock-btn");
  var elPatErr = document.getElementById("pat-err");
  var elPatHintRight = document.getElementById("pat-hint-right");
  var elThemeBtn = document.getElementById("theme-btn");
  var elThemeIcon = document.getElementById("theme-icon");
  var elLive = document.getElementById("live-status");

  function announce(msg) {
    if (elLive) elLive.textContent = msg;
  }

  // --- Theme ---
  function getTheme() {
    var attr = document.documentElement.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") return attr;
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function syncThemeIcon() {
    if (!elThemeIcon) return;
    var dark = getTheme() === "dark";
    elThemeIcon.innerHTML = dark ? ICON_SUN : ICON_MOON;
    if (elThemeBtn) elThemeBtn.setAttribute("title", dark ? "라이트 모드" : "다크 모드");
  }

  if (elThemeBtn) {
    elThemeBtn.addEventListener("click", function () {
      var next = getTheme() === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
      syncThemeIcon();
    });
  }
  syncThemeIcon();

  function friendlyApiError(err) {
    if (!err) return "오류가 발생했습니다.";
    if (err.name === "AbortError") return "취소됨";
    if (err.status === 401) return "유효하지 않거나 만료된 토큰입니다 (401).";
    if (err.status === 403) return "권한 부족 또는 호출 한도 초과입니다 (403).";
    if (err.status === 404) return "저장소를 찾을 수 없습니다 (404).";
    return "api.github.com 연결에 실패했습니다.";
  }

  function setPatErr(msg) {
    if (!elPatErr) return;
    elPatErr.textContent = msg || "";
    elPatErr.hidden = !msg;
  }

  function mergeLiveRepos(liveList) {
    var publicMap = {};
    state.publicRepos.forEach(function (r) { publicMap[r.name] = r; });
    var selfRepo = (state.owner + ".github.io").toLowerCase();
    var merged = [];
    liveList.forEach(function (raw) {
      if (raw.name.toLowerCase() === selfRepo) return;
      var existing = publicMap[raw.name];
      var branch = raw.default_branch || "main";
      merged.push({
        owner: raw.owner.login,
        name: raw.name,
        private: !!raw.private,
        default_branch: branch,
        pushed_at: raw.pushed_at || "",
        source_zip_url: raw.private
          ? null
          : "https://github.com/" + raw.owner.login + "/" + raw.name + "/archive/refs/heads/" + encodeURIComponent(branch) + ".zip",
        release: existing ? existing.release : null,
      });
    });
    state.repos = merged;
  }

  function updatePatUi() {
    var live = !!state.token;
    if (elPatDot) {
      elPatDot.hidden = !live;
      elPatDot.className = live ? "dot dot--ok" : "dot";
    }
    if (elPatBtn) elPatBtn.classList.toggle("is-live", live);
    if (elPatBtnLabel) elPatBtnLabel.textContent = live ? "비공개 연결됨" : "PAT";
    if (elPatLockBtn) elPatLockBtn.hidden = !live;
    if (elPatHintRight) {
      if (live) {
        var priv = state.repos.filter(function (r) { return r.private; }).length;
        elPatHintRight.textContent = "비공개 " + priv + "개 포함";
      } else {
        elPatHintRight.textContent = "";
      }
    }
  }

  function connectPat(token, keepInSession) {
    var clean = String(token || "").trim();
    if (!clean) {
      setPatErr("토큰을 입력해 주세요.");
      return;
    }
    setPatErr("");
    if (elPatSubmit) {
      elPatSubmit.disabled = true;
      elPatSubmit.textContent = "연결 중";
    }

    apiFetch("/user/repos?per_page=100&sort=pushed&affiliation=owner", clean)
      .then(function (repos) {
        state.token = clean;
        try {
          if (keepInSession) sessionStorage.setItem(STORAGE_KEY, clean);
          else sessionStorage.removeItem(STORAGE_KEY);
        } catch (_) {}
        mergeLiveRepos(repos);
        state.selectedIdx = 0;
        if (elPatInput) elPatInput.value = "";
        if (elPatBar) elPatBar.hidden = true;
        if (elPatBtn) elPatBtn.setAttribute("aria-expanded", "false");
        updatePatUi();
        render();
        if (elSearch) elSearch.focus();
        announce("비공개 저장소가 연결되었습니다.");
      })
      .catch(function (err) {
        setPatErr(friendlyApiError(err));
      })
      .finally(function () {
        if (elPatSubmit) {
          elPatSubmit.disabled = false;
          elPatSubmit.textContent = "연결";
        }
      });
  }

  function lockPat() {
    Object.keys(state.activeDownloads).forEach(function (k) {
      try { state.activeDownloads[k].abort(); } catch (_) {}
    });
    state.activeDownloads = {};
    state.rowStatus = {};
    state.token = "";
    state.repos = state.publicRepos.slice();
    state.selectedIdx = 0;
    try { sessionStorage.removeItem(STORAGE_KEY); } catch (_) {}
    if (elPatBar) elPatBar.hidden = true;
    if (elPatBtn) elPatBtn.setAttribute("aria-expanded", "false");
    updatePatUi();
    render();
    announce("토큰이 삭제되었습니다.");
  }

  function getFiltered() {
    var q = state.query.trim().toLowerCase();
    return state.repos.filter(function (r) {
      if (!q) return true;
      var tag = (r.release && r.release.tag) || "";
      return (r.name + " " + tag).toLowerCase().indexOf(q) !== -1;
    });
  }

  function renderSublist(repo) {
    var assets = repo.release && repo.release.assets;
    if (!assets || !assets.length) return "";
    var items = assets
      .map(function (a) {
        return (
          '<li class="subrow">' +
          '<span class="subrow-name" title="' + escapeHtml(a.name) + '">' + escapeHtml(shortAssetName(a.name)) + "</span>" +
          '<span class="subrow-end">' +
          '<span class="row-size">' + escapeHtml(a.size_label || formatSize(a.size)) + "</span>" +
          '<a class="sub-btn" href="' + escapeHtml(a.url) + '" download>받기</a>' +
          "</span>" +
          "</li>"
        );
      })
      .join("");
    return '<ul class="sublist">' + items + "</ul>";
  }

  function renderRow(repo, idx) {
    var nameEsc = escapeHtml(repo.name);
    var rel = repo.release;
    var assets = (rel && rel.assets) || [];
    var isOpen = !!state.expanded[repo.name];
    var isSelected = idx === state.selectedIdx;
    var status = state.rowStatus[repo.name];

    var lockHtml = repo.private ? ICON_LOCK_SM : "";
    var tagHtml = rel ? '<span class="row-tag">' + escapeHtml(rel.tag) + "</span>" : "";

    var sizeHtml = "";
    var btnHtml = "";

    if (repo.private) {
      if (status && status.phase === "busy") {
        btnHtml =
          '<button type="button" class="act-btn act-btn--busy" data-cancel-zip="' + nameEsc + '" title="클릭하여 취소">' +
          escapeHtml(status.label) + "</button>";
      } else if (status && status.phase === "done") {
        btnHtml = '<button type="button" class="act-btn act-btn--done" data-api-zip="' + nameEsc + '">완료</button>';
      } else if (status && status.phase === "err") {
        btnHtml = '<button type="button" class="act-btn act-btn--err" data-api-zip="' + nameEsc + '">재시도</button>';
      } else {
        btnHtml = '<button type="button" class="act-btn" data-api-zip="' + nameEsc + '">ZIP</button>';
      }
    } else if (assets.length > 1) {
      btnHtml =
        '<button type="button" class="act-btn act-btn--primary" data-toggle-rel="' + nameEsc + '" aria-expanded="' + (isOpen ? "true" : "false") + '">' +
        "<span>릴리즈 " + assets.length + "</span>" + ICON_CHEV + "</button>";
    } else if (assets.length === 1) {
      sizeHtml = '<span class="row-size">' + escapeHtml(assets[0].size_label || formatSize(assets[0].size)) + "</span>";
      btnHtml = '<a class="act-btn act-btn--primary" href="' + escapeHtml(assets[0].url) + '" download>받기</a>';
    } else {
      btnHtml = '<a class="act-btn" href="' + escapeHtml(repo.source_zip_url) + '" download>ZIP</a>';
    }

    var progressHtml = "";
    if (status && status.pct != null) {
      var fillCls = status.phase === "done" ? " is-done" : status.phase === "err" ? " is-err" : "";
      progressHtml =
        '<div class="row-progress" aria-hidden="true">' +
        '<div class="row-progress-fill' + fillCls + '" style="width:' + Math.max(0, Math.min(100, status.pct)) + '%"></div>' +
        "</div>";
    }

    var errHtml = status && status.phase === "err" && status.error
      ? '<div class="row-err-msg">' + escapeHtml(status.error) + "</div>"
      : "";

    var subHtml = (!repo.private && assets.length > 1 && isOpen) ? renderSublist(repo) : "";

    return (
      '<li class="row' + (isOpen ? " is-open" : "") + (isSelected ? " is-selected" : "") + '" data-idx="' + idx + '" data-repo="' + nameEsc + '">' +
      '<div class="row-line">' +
      '<div class="row-id">' + lockHtml + '<span class="row-name">' + nameEsc + "</span>" + tagHtml + "</div>" +
      '<div class="row-end">' + sizeHtml + btnHtml + "</div>" +
      progressHtml +
      "</div>" +
      errHtml +
      subHtml +
      "</li>"
    );
  }

  function render() {
    var list = getFiltered();
    if (state.selectedIdx >= list.length) state.selectedIdx = Math.max(0, list.length - 1);
    if (elCount) elCount.textContent = String(list.length);
    if (!elList || !elEmpty) return;
    if (!list.length) {
      elList.innerHTML = "";
      elEmpty.hidden = false;
      return;
    }
    elEmpty.hidden = true;
    elList.innerHTML = list.map(renderRow).join("");
  }

  function findRepo(name) {
    for (var i = 0; i < state.repos.length; i++) {
      if (state.repos[i].name === name) return state.repos[i];
    }
    return null;
  }

  function startPrivateZip(repoName) {
    var repo = findRepo(repoName);
    if (!repo || state.activeDownloads[repoName]) return;
    var controller = typeof AbortController === "function" ? new AbortController() : { signal: undefined, abort: function () {} };
    state.activeDownloads[repoName] = controller;
    state.rowStatus[repoName] = { phase: "busy", pct: 5, label: "조회 중" };
    render();

    downloadRepoZipViaApi(repo, state.token, controller.signal, function (p) {
      state.rowStatus[repoName] = { phase: "busy", pct: p.pct, label: p.label };
      render();
    })
      .then(function (res) {
        state.rowStatus[repoName] = { phase: "done", pct: 100 };
        render();
        announce(res.filename + " 다운로드를 시작했습니다.");
        setTimeout(function () {
          if (state.rowStatus[repoName] && state.rowStatus[repoName].phase === "done") {
            delete state.rowStatus[repoName];
            render();
          }
        }, 2200);
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") {
          delete state.rowStatus[repoName];
        } else {
          state.rowStatus[repoName] = { phase: "err", pct: 100, error: friendlyApiError(err) };
        }
        render();
      })
      .finally(function () {
        delete state.activeDownloads[repoName];
      });
  }

  function triggerSelectedRow() {
    var list = getFiltered();
    var repo = list[state.selectedIdx];
    if (!repo) return;
    if (repo.private) {
      if (state.activeDownloads[repo.name]) {
        state.activeDownloads[repo.name].abort();
      } else {
        startPrivateZip(repo.name);
      }
      return;
    }
    var assets = (repo.release && repo.release.assets) || [];
    if (assets.length > 1) {
      if (state.expanded[repo.name]) delete state.expanded[repo.name];
      else state.expanded[repo.name] = true;
      render();
      return;
    }
    var href = assets.length === 1 ? assets[0].url : repo.source_zip_url;
    if (href) {
      var a = document.createElement("a");
      a.href = href;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }

  // --- Events ---
  if (elSearch) {
    elSearch.addEventListener("input", function () {
      state.query = elSearch.value;
      state.selectedIdx = 0;
      render();
    });
  }

  if (elPatBtn && elPatBar) {
    elPatBtn.addEventListener("click", function () {
      var open = elPatBar.hidden;
      elPatBar.hidden = !open;
      elPatBtn.setAttribute("aria-expanded", open ? "true" : "false");
      setPatErr("");
      if (open && elPatInput) elPatInput.focus();
    });
  }

  if (elPatForm) {
    elPatForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      connectPat(elPatInput ? elPatInput.value : "", !!(elPatRemember && elPatRemember.checked));
    });
  }

  if (elPatLockBtn) {
    elPatLockBtn.addEventListener("click", lockPat);
  }

  if (elList) {
    elList.addEventListener("click", function (ev) {
      var rowEl = ev.target.closest(".row");
      if (rowEl) {
        var idx = parseInt(rowEl.getAttribute("data-idx"), 10);
        if (!isNaN(idx)) state.selectedIdx = idx;
      }

      var cancelBtn = ev.target.closest("[data-cancel-zip]");
      if (cancelBtn) {
        var cName = cancelBtn.getAttribute("data-cancel-zip");
        if (state.activeDownloads[cName]) state.activeDownloads[cName].abort();
        return;
      }

      var zipBtn = ev.target.closest("[data-api-zip]");
      if (zipBtn) {
        startPrivateZip(zipBtn.getAttribute("data-api-zip"));
        return;
      }

      var relBtn = ev.target.closest("[data-toggle-rel]");
      if (relBtn) {
        var rName = relBtn.getAttribute("data-toggle-rel");
        if (state.expanded[rName]) delete state.expanded[rName];
        else state.expanded[rName] = true;
        render();
        return;
      }

      if (rowEl && !ev.target.closest("a, button")) {
        var name = rowEl.getAttribute("data-repo");
        var repo = findRepo(name);
        var assets = repo && !repo.private && repo.release && repo.release.assets;
        if (assets && assets.length > 1) {
          if (state.expanded[name]) delete state.expanded[name];
          else state.expanded[name] = true;
        }
        render();
      }
    });
  }

  document.addEventListener("keydown", function (ev) {
    var active = document.activeElement;
    var inPat = elPatBar && !elPatBar.hidden && elPatBar.contains(active);
    if (inPat) {
      if (ev.key === "Escape") {
        elPatBar.hidden = true;
        if (elPatBtn) elPatBtn.setAttribute("aria-expanded", "false");
        if (elSearch) elSearch.focus();
      }
      return;
    }

    var list = getFiltered();
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      if (list.length) {
        state.selectedIdx = (state.selectedIdx + 1) % list.length;
        render();
      }
    } else if (ev.key === "ArrowUp") {
      ev.preventDefault();
      if (list.length) {
        state.selectedIdx = (state.selectedIdx - 1 + list.length) % list.length;
        render();
      }
    } else if (ev.key === "Enter" && active === elSearch) {
      ev.preventDefault();
      triggerSelectedRow();
    } else if (ev.key === "Escape") {
      if (state.query) {
        state.query = "";
        if (elSearch) elSearch.value = "";
        state.selectedIdx = 0;
        render();
      } else if (Object.keys(state.expanded).length) {
        state.expanded = {};
        render();
      }
    } else if (ev.key === "/" && active !== elSearch && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      ev.preventDefault();
      if (elSearch) elSearch.focus();
    }
  });

  // Init
  updatePatUi();
  render();
  if (elSearch && window.innerWidth > 640) {
    elSearch.focus();
  }

  try {
    var saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) connectPat(saved, true);
  } catch (_) {}
})();
