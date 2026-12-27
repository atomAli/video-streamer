/*
 * My library - plays the downloaded movies/episodes from the download host.
 * Reads /tv/my-media.json (written by scripts/process-downloads.js).
 * Remote-friendly via VideoPlayer.
 */
(function () {
    'use strict';

    var items = [];
    var state = 'boot';
    var index = 0;

    var loadingEl, errorEl, errorMsgEl;
    var libraryView, libraryList, libraryCount;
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
            if (i === index) { cls += ' focused'; }
            if (!items[i].url) { cls += ' disabled'; }
            rows[i].className = cls;
        }
        ensureVisible(libraryList, rows[index]);
    }

    function playItem(idx) {
        var item = items[idx];
        if (!item || !item.url) { return; }
        index = idx;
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
                    if (index > 0) { index--; applyFocus(); }
                } else if (k === 40) {
                    if (index < n - 1) { index++; applyFocus(); }
                } else if (isEnter) {
                    playItem(index);
                }
            }
            if (isBack) { e.preventDefault(); goMenu(); }
            if (k === 38 || k === 40) { e.preventDefault(); }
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

    function onDomReady(fn) {
        if (document.readyState === 'complete' || document.readyState === 'interactive') {
            fn();
        } else {
            document.addEventListener('DOMContentLoaded', fn, false);
        }
    }

    function loadLibrary() {
        showView('loading');
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '../my-media.json?_=' + (new Date().getTime()), true);
        xhr.onload = function () {
            var data = null;
            if (xhr.status >= 200 && xhr.status < 300) {
                try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
            }
            items = Array.isArray(data) ? data : [];
            index = 0;
            renderLibrary();
            applyFocus();
            showView('library');
        };
        xhr.onerror = function () {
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

        loadLibrary();
    }

    if (typeof document.addEventListener === 'function') {
        document.addEventListener('DOMContentLoaded', init, false);
    } else {
        window.onload = init;
    }
})();
