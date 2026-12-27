/*
 * My library - plays the downloaded movies/episodes from the download host.
 * Reads /tv/my-media.json (written by scripts/process-downloads.js) and
 * /tv/download-status.json (progress of downloads in progress).
 * Each item has a حذف button that dispatches the workflow with action=delete.
 * Remote-friendly via VideoPlayer.
 */
(function () {
    'use strict';

    var items = [];
    var state = 'boot';
    var index = 0;
    var part = 'row';      /* 'row' | 'del' */
    var lastLibraryRaw = null;
    var activeStatusCount = 0;
    var deletePending = {}; /* id -> time of delete request */
    var statusPollCount = 0;
    var statusTimer = null;

    var loadingEl, errorEl, errorMsgEl;
    var libraryView, libraryList, libraryCount;
    var statusSection, statusList;
    var playerView;

    function $(id) {
        return document.getElementById(id);
    }

    function goMenu() {
        window.location.href = '../index.html';
    }

    function showView(name) {
        state = name;
        setHidden(loadingEl, name !== 'loading');
        setHidden(errorEl, name !== 'error');
        setHidden(libraryView, name !== 'library');
        setHidden(playerView, name !== 'player');
    }

    function setHidden(el, hidden) {
        if (!el) { return; }
        if (hidden) {
            el.classList.add('hidden');
        } else {
            el.classList.remove('hidden');
        }
    }

    function ensureVisible(container, el) {
        if (!container || !el) { return; }
        var top = el.offsetTop;
        var bottom = top + el.offsetHeight;
        var viewTop = container.scrollTop;
        var viewBottom = viewTop + container.clientHeight;
        if (top < viewTop) {
            container.scrollTop = top;
        } else if (bottom > viewBottom) {
            container.scrollTop = bottom - container.clientHeight;
        }
    }

    function sizeLabel(bytes) {
        if (!bytes || !isFinite(bytes)) { return ''; }
        var mb = bytes / (1024 * 1024);
        return Math.round(mb) + ' MB';
    }

    function stageLabel(stage) {
        if (stage === 'downloading') { return 'در حال دانلود منبع'; }
        if (stage === 'transcoding') { return 'در حال تبدیل به ۴۸۰p'; }
        if (stage === 'uploading') { return 'در حال آپلود روی هاست'; }
        if (stage === 'failed') { return 'خطا'; }
        return 'در حال شروع';
    }

    function etaText(sec) {
        if (sec === null || sec === undefined || !isFinite(sec) || sec < 0) { return ''; }
        sec = Math.round(sec);
        if (sec < 60) { return 'زمان تقریبی: کمتر از یک دقیقه'; }
        var m = Math.ceil(sec / 60);
        if (m < 60) { return 'زمان تقریبی: حدود ' + m + ' دقیقه'; }
        var h = Math.floor(m / 60);
        var rem = m % 60;
        return 'زمان تقریبی: حدود ' + h + ' ساعت' + (rem ? ' و ' + rem + ' دقیقه' : '');
    }

    function isDeleting(item) {
        if (!item || !item.id) { return false; }
        var t = deletePending[item.id];
        if (!t) { return false; }
        if ((new Date().getTime() - t) > 150000) {
            delete deletePending[item.id];
            return false;
        }
        return true;
    }

    function renderStatus(list) {
        if (!statusSection || !statusList) { return; }
        var active = [];
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].stage) { active.push(list[i]); }
        }
        var prev = activeStatusCount;
        activeStatusCount = active.length;

        if (!active.length) {
            statusSection.classList.add('hidden');
            statusList.innerHTML = '';
            if (prev > 0) { loadLibrary(true); }
            return;
        }

        statusSection.classList.remove('hidden');
        statusList.innerHTML = '';
        for (var j = 0; j < active.length; j++) {
            var it = active[j];
            var row = document.createElement('div');
            row.className = 'ns-dl-item' + (it.stage === 'failed' ? ' failed' : '');

            var head = document.createElement('div');
            head.className = 'ns-dl-head';

            var name = document.createElement('span');
            name.className = 'ns-dl-name';
            name.textContent = (it.show ? it.show + ' - ' : '') + (it.episode || 'ویدیو');
            head.appendChild(name);

            var stage = document.createElement('span');
            stage.className = 'ns-dl-stage';
            stage.textContent = stageLabel(it.stage);
            head.appendChild(stage);
            row.appendChild(head);

            var pct = Math.max(0, Math.min(100, Math.round(Number(it.progress) || 0)));
            var bar = document.createElement('div');
            bar.className = 'ns-dl-bar';
            var fill = document.createElement('div');
            fill.className = 'ns-dl-bar-fill';
            fill.style.width = pct + '%';
            bar.appendChild(fill);
            row.appendChild(bar);

            var meta = document.createElement('div');
            meta.className = 'ns-dl-meta';
            var left = document.createElement('span');
            left.textContent = (it.stage === 'failed') ? (it.message || 'خطا در دانلود') : (pct + '%');
            meta.appendChild(left);
            var right = document.createElement('span');
            right.textContent = (it.stage === 'failed') ? '' : etaText(it.eta_seconds);
            meta.appendChild(right);
            row.appendChild(meta);

            statusList.appendChild(row);
        }
    }

    function loadStatus() {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '../download-status.json?_=' + (new Date().getTime()), true);
        if ('timeout' in xhr) { xhr.timeout = 10000; }
        xhr.onload = function () {
            if (xhr.status < 200 || xhr.status >= 300) {
                renderStatus([]);
                return;
            }
            var doc = null;
            try { doc = JSON.parse(xhr.responseText); } catch (e) { doc = null; }
            var list = (doc && Array.isArray(doc.items)) ? doc.items : [];
            renderStatus(list);
        };
        xhr.onerror = function () { /* keep whatever is shown */ };
        xhr.send();
    }

    function renderLibrary() {
        libraryList.innerHTML = '';
        libraryCount.textContent = items.length ? (items.length + ' مورد') : '';

        if (!items.length) {
            var empty = document.createElement('div');
            empty.className = 'ns-empty';
            empty.textContent = 'هنوز چیزی دانلود نشده - از سریال های جدید دکمهٔ دانلود را بزنید';
            libraryList.appendChild(empty);
            return;
        }

        for (var i = 0; i < items.length; i++) {
            (function (idx) {
                var item = items[idx];
                var row = document.createElement('div');
                row.className = 'ns-ep';
                row.setAttribute('data-index', idx);

                var title = document.createElement('span');
                title.className = 'ns-ep-title';
                title.textContent = item.episode || item.title || 'ویدیو';
                row.appendChild(title);

                var tag = document.createElement('span');
                tag.className = 'ns-ep-tag';
                var meta = [];
                if (item.show) { meta.push(item.show); }
                if (item.size_bytes) { meta.push(sizeLabel(item.size_bytes)); }
                tag.textContent = meta.join(' · ');
                row.appendChild(tag);

                if (item.id || item.source) {
                    var del = document.createElement('button');
                    del.className = 'ns-dl danger' + (part === 'del' && idx === index ? ' focused' : '');
                    del.setAttribute('type', 'button');
                    del.setAttribute('data-index', idx);
                    del.textContent = isDeleting(item) ? 'در حال حذف' : 'حذف';
                    del.addEventListener('click', function (e) {
                        if (e && e.stopPropagation) { e.stopPropagation(); }
                        requestDelete(idx);
                    });
                    row.appendChild(del);
                }

                row.addEventListener('click', function () { playItem(idx); });
                libraryList.appendChild(row);
            })(i);
        }
    }

    function applyFocus() {
        if (!items.length) { return; }
        var rows = libraryList.children;
        for (var i = 0; i < rows.length; i++) {
            var cls = 'ns-ep';
            if (i === index && part === 'row') { cls += ' focused'; }
            if (!items[i].url) { cls += ' disabled'; }
            rows[i].className = cls;

            var btn = rows[i].querySelector ? rows[i].querySelector('.ns-dl') : null;
            if (btn) {
                var bcls = 'ns-dl danger';
                if (i === index && part === 'del') { bcls += ' focused'; }
                btn.className = bcls;
                btn.textContent = isDeleting(items[i]) ? 'در حال حذف' : 'حذف';
            }
        }
        ensureVisible(libraryList, rows[index]);
    }

    function requestDelete(idx) {
        var item = items[idx];
        if (!item) { return; }
        if (isDeleting(item)) { return; }
        var id = item.id || '';
        if (!/^[0-9a-f]{32}$/.test(id)) { return; }

        var cfg = window.__CVP_TV_CONFIG__ || {};
        if (!cfg.token || !cfg.repo || !cfg.workflow) { return; }

        deletePending[id] = new Date().getTime();
        applyFocus();

        var apiUrl = 'https://api.github.com/repos/' + cfg.repo +
            '/actions/workflows/' + cfg.workflow + '/dispatches';
        var body = JSON.stringify({
            ref: cfg.ref || 'main',
            inputs: {
                action: 'delete',
                id: id,
                url: item.source || '',
                show: item.show || '',
                episode: item.episode || ''
            }
        });

        var xhr = new XMLHttpRequest();
        xhr.open('POST', apiUrl, true);
        xhr.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
        xhr.setRequestHeader('Accept', 'application/vnd.github+json');
        xhr.setRequestHeader('Content-Type', 'application/json');
        if ('timeout' in xhr) { xhr.timeout = 20000; }
        xhr.onload = function () {
            if (xhr.status < 200 || xhr.status >= 300) {
                delete deletePending[id];
                applyFocus();
            }
        };
        xhr.onerror = function () {
            delete deletePending[id];
            applyFocus();
        };
        if ('ontimeout' in xhr) {
            xhr.ontimeout = function () {
                delete deletePending[id];
                applyFocus();
            };
        }
        xhr.send(body);
    }

    function playItem(idx) {
        var item = items[idx];
        if (!item || !item.url) { return; }
        index = idx;
        part = 'row';
        showView('player');
        VideoPlayer.stop();
        VideoPlayer.load(item.url, item.episode || item.title || '');
        VideoPlayer.play();
    }

    function exitPlayer() {
        VideoPlayer.stop();
        showView('library');
        applyFocus();
    }

    function togglePlay() {
        VideoPlayer.togglePlayPause();
        VideoPlayer.showControls();
    }

    function wireButtons() {
        var map = {
            'btn-library-back': goMenu,
            'btn-exit': exitPlayer,
            'btn-play': togglePlay,
            'btn-rew': function () { VideoPlayer.seekBackward(); VideoPlayer.showControls(); },
            'btn-fwd': function () { VideoPlayer.seekForward(); VideoPlayer.showControls(); },
            'btn-voldn': function () { VideoPlayer.volumeDown(); VideoPlayer.showControls(); },
            'btn-volup': function () { VideoPlayer.volumeUp(); VideoPlayer.showControls(); }
        };
        for (var id in map) {
            var el = $(id);
            if (el) { el.addEventListener('click', map[id]); }
        }
    }

    function onKeyDown(e) {
        var k = e.keyCode || e.which;
        var isBack = (k === 27 || k === 10009 || k === 461 || k === 403 || k === 413);
        var isEnter = (k === 13 || k === 32 || k === 415 || k === 10252);

        if (state === 'library') {
            var n = items.length;
            if (n > 0) {
                if (k === 38) {
                    if (index > 0) { index--; part = 'row'; applyFocus(); }
                } else if (k === 40) {
                    if (index < n - 1) { index++; part = 'row'; applyFocus(); }
                } else if (k === 39) {
                    if (part === 'row' && libraryList.children[index].querySelector('.ns-dl')) {
                        part = 'del';
                        applyFocus();
                    }
                } else if (k === 37) {
                    if (part === 'del') {
                        part = 'row';
                        applyFocus();
                    }
                } else if (isEnter) {
                    if (part === 'del') {
                        requestDelete(index);
                    } else {
                        playItem(index);
                    }
                }
            }
            if (isBack) { e.preventDefault(); goMenu(); }
            if (k >= 37 && k <= 40) { e.preventDefault(); }
        } else if (state === 'player') {
            if (isBack) {
                e.preventDefault();
                exitPlayer();
            } else if (isEnter) {
                togglePlay();
            } else if (k === 37) {
                VideoPlayer.seekBackward();
            } else if (k === 39) {
                VideoPlayer.seekForward();
            } else if (k === 38) {
                VideoPlayer.volumeUp();
            } else if (k === 40) {
                VideoPlayer.volumeDown();
            }
            if (k >= 37 && k <= 40) { e.preventDefault(); }
        } else if (state === 'error') {
            if (isBack) { e.preventDefault(); goMenu(); }
        }
    }

    function loadLibrary(silent) {
        if (!silent) {
            showView('loading');
        }
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '../my-media.json?_=' + (new Date().getTime()), true);
        xhr.onload = function () {
            var data = null;
            if (xhr.status >= 200 && xhr.status < 300) {
                try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
            }
            var raw = JSON.stringify(data || []);
            items = Array.isArray(data) ? data : [];
            if (silent && raw === lastLibraryRaw) { return; }
            lastLibraryRaw = raw;
            if (index >= items.length) { index = Math.max(0, items.length - 1); }
            renderLibrary();
            if (part === 'del') {
                var frow = libraryList.children[index];
                if (!frow || !frow.querySelector || !frow.querySelector('.ns-dl')) { part = 'row'; }
            }
            applyFocus();
            if (!silent) { showView('library'); }
        };
        xhr.onerror = function () {
            if (silent) { return; }
            items = [];
            renderLibrary();
            showView('library');
        };
        xhr.send();
    }

    function init() {
        loadingEl = $('loading');
        errorEl = $('error');
        errorMsgEl = $('error-message');
        libraryView = $('library-view');
        libraryList = $('library-list');
        libraryCount = $('library-count');
        statusSection = $('download-status');
        statusList = $('download-status-list');
        playerView = $('player-view');

        document.title = 'فیلم و سریال های من';

        VideoPlayer.init();
        VideoPlayer.onEnded(exitPlayer);
        VideoPlayer.onStateChanged(function (playing) {
            var b = $('btn-play');
            if (b) { b.textContent = playing ? 'Pause' : 'Play'; }
        });
        wireButtons();
        window.addEventListener('keydown', onKeyDown, false);

        loadLibrary(false);
        loadStatus();
        statusTimer = setInterval(function () {
            if (state === 'player') { return; }
            loadStatus();
            statusPollCount++;
            if (statusPollCount % 3 === 0) { loadLibrary(true); }
        }, 5000);
    }

    if (typeof document.addEventListener === 'function') {
        document.addEventListener('DOMContentLoaded', init, false);
    } else {
        window.onload = init;
    }
})();
