/*
 * New series section - lists the latest series from ispanechannel.it.com/serial/
 * and opens each show's episodes. Each episode can be played or its download
 * requested ("دانلود") by dispatching the GitHub Actions download workflow;
 * downloaded episodes play from the library copy. Remote-friendly
 * (enter/back/arrows + mouse) via VideoPlayer.
 */
(function () {
    'use strict';

    var COLS = 4;

    var shows = [];
    var library = [];
    var follows = [];
    var followBusy = false;
    var followBtn = null;
    var PENDING_KEY = 'tv_follow_pending';
    var pendingFollows = {}; /* show url -> { action: follow|unfollow, at } */
    var currentShow = null;
    var state = 'boot';
    var showIndex = 0;
    var epIndex = 0;
    var epPart = 'row';   /* 'row' | 'dl' */
    var dlStates = {};    /* episode index -> idle | queued | done | error */
    var dlButtons = {};   /* episode index -> button element */

    var loadingEl, errorEl, errorMsgEl;
    var showsView, showsGrid, showsCount;
    var episodesView, episodesList, episodesTitle, episodesCount;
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
        setHidden(showsView, name !== 'shows');
        setHidden(episodesView, name !== 'episodes');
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

    function showError(msg) {
        if (errorMsgEl) { errorMsgEl.textContent = msg; }
        showView('error');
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

    function makePlaceholder(title) {
        var ph = document.createElement('div');
        ph.className = 'ns-noposter';
        var letter = document.createElement('span');
        letter.textContent = (title || '?').charAt(0);
        ph.appendChild(letter);
        return ph;
    }

    function isDirectMp4(url) {
        return !!url && /^https?:\/\/.+\.mp4(\?.*)?$/i.test(url);
    }

    function isYoutubeUrl(url) {
        return !!url && /^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^#]*v=|embed\/|shorts\/)|youtu\.be\/)[\w-]{6,}/i.test(url);
    }

    function canDownload(url) {
        return isDirectMp4(url) || isYoutubeUrl(url);
    }

    function pickStream(ep) {
        var streams = (ep && ep.streams) ? ep.streams : [];
        for (var i = 0; i < streams.length; i++) {
            if (isDirectMp4(streams[i])) { return streams[i]; }
        }
        return streams.length ? streams[0] : '';
    }

    function findLibraryItem(sourceUrl) {
        for (var i = 0; i < library.length; i++) {
            if (library[i] && library[i].source === sourceUrl) { return library[i]; }
        }
        return null;
    }

    function dlLabel(st) {
        if (st === 'queued') { return 'در صف دانلود'; }
        if (st === 'done') { return 'دانلود شد'; }
        if (st === 'error') { return 'تلاش دوباره'; }
        return 'دانلود';
    }

    function loadLibrary() {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '../my-media.json?_=' + (new Date().getTime()), true);
        xhr.onload = function () {
            if (xhr.status < 200 || xhr.status >= 300) { return; }
            var data = null;
            try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
            if (!Array.isArray(data)) { return; }
            library = data;
            syncDownloadedStates();
        };
        xhr.onerror = function () { /* no library yet */ };
        xhr.send();
    }

    function syncDownloadedStates() {
        if (state !== 'episodes' || !currentShow) { return; }
        var eps = currentShow.episodes || [];
        for (var i = 0; i < eps.length; i++) {
            if (!dlButtons[i]) { continue; }
            var stream = pickStream(eps[i]);
            if (canDownload(stream) && findLibraryItem(stream)) {
                dlStates[i] = 'done';
                updateDlButton(i);
            }
        }
    }

    function toPersianDigits(str) {
        var map = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
        return String(str).replace(/[0-9]/g, function (d) { return map[Number(d)]; });
    }

    function toJalali(gy, gm, gd) {
        var gDaysInMonth = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
        var jy = (gy <= 1600) ? 0 : 979;
        gy -= (gy <= 1600) ? 621 : 1600;
        var gy2 = (gm > 2) ? (gy + 1) : gy;
        var days = (365 * gy) + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100)
            + Math.floor((gy2 + 399) / 400) - 80 + gd + gDaysInMonth[gm - 1];
        jy += 33 * Math.floor(days / 12053);
        days %= 12053;
        jy += 4 * Math.floor(days / 1461);
        days %= 1461;
        if (days > 365) {
            jy += Math.floor((days - 1) / 365);
            days = (days - 1) % 365;
        }
        var jm = (days < 186) ? (1 + Math.floor(days / 31)) : (7 + Math.floor((days - 186) / 30));
        var jd = 1 + ((days < 186) ? (days % 31) : ((days - 186) % 30));
        return [jy, jm, jd];
    }

    var JALALI_MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور',
        'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];

    function formatUpdatedAt() {
        var el = $('shows-updated');
        if (!el) { return; }
        var iso = window.__CVP_NEW_SERIES_UPDATED_AT__;
        if (!iso) { el.classList.add('hidden'); return; }
        var d = new Date(iso);
        if (isNaN(d.getTime())) { el.classList.add('hidden'); return; }
        var j = toJalali(d.getFullYear(), d.getMonth() + 1, d.getDate());
        var hh = d.getHours();
        var mm = d.getMinutes();
        var time = (hh < 10 ? '0' + hh : '' + hh) + ':' + (mm < 10 ? '0' + mm : '' + mm);
        el.textContent = 'آخرین بروزرسانی لیست: ' +
            toPersianDigits(j[2] + ' ' + JALALI_MONTHS[j[1] - 1] + ' ' + j[0]) +
            ' – ساعت ' + toPersianDigits(time);
        el.classList.remove('hidden');
    }

    function normUrl(u) {
        return String(u || '').replace(/\/+$/, '');
    }

    function serverFollows(show) {
        var key = normUrl(show && show.url);
        for (var i = 0; i < follows.length; i++) {
            if (follows[i] && normUrl(follows[i].url) === key) { return true; }
        }
        return false;
    }

    function loadPendingFollows() {
        try {
            var raw = window.localStorage.getItem(PENDING_KEY);
            if (!raw) { return; }
            var obj = JSON.parse(raw);
            if (!obj || typeof obj !== 'object') { return; }
            var now = new Date().getTime();
            for (var k in obj) {
                if (obj.hasOwnProperty && !obj.hasOwnProperty(k)) { continue; }
                var p = obj[k];
                if (p && p.action && (now - (Number(p.at) || 0)) < 1800000) {
                    pendingFollows[k] = p;
                }
            }
        } catch (e) { /* noop */ }
    }

    function savePendingFollows() {
        try {
            window.localStorage.setItem(PENDING_KEY, JSON.stringify(pendingFollows));
        } catch (e) { /* noop */ }
    }

    function isFollowed(show) {
        if (!show) { return false; }
        var key = normUrl(show.url);
        if (pendingFollows[key]) { return pendingFollows[key].action === 'follow'; }
        return serverFollows(show);
    }

    function loadFollows() {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', '../follows.json?_=' + (new Date().getTime()), true);
        xhr.onload = function () {
            if (xhr.status < 200 || xhr.status >= 300) { return; }
            var data = null;
            try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
            var list = (data && Array.isArray(data.shows)) ? data.shows : [];
            follows = list;

            /* A queued follow/unfollow run has taken effect once follows.json agrees. */
            var now = new Date().getTime();
            var changed = false;
            for (var key in pendingFollows) {
                if (pendingFollows.hasOwnProperty && !pendingFollows.hasOwnProperty(key)) { continue; }
                var p = pendingFollows[key];
                if (!p || (now - (Number(p.at) || 0)) > 1800000) {
                    delete pendingFollows[key];
                    changed = true;
                    continue;
                }
                var serverHas = false;
                for (var i = 0; i < follows.length; i++) {
                    if (follows[i] && normUrl(follows[i].url) === key) { serverHas = true; break; }
                }
                if ((p.action === 'follow' && serverHas) || (p.action === 'unfollow' && !serverHas)) {
                    delete pendingFollows[key];
                    changed = true;
                }
            }
            if (changed) { savePendingFollows(); }
            updateFollowButton();
        };
        xhr.onerror = function () { /* no follows yet */ };
        xhr.send();
    }

    function updateFollowButton() {
        if (!followBtn) { return; }
        if (!currentShow) {
            followBtn.className = 'ns-follow';
            return;
        }
        var followed = isFollowed(currentShow);
        var cls = 'ns-follow';
        if (followed) { cls += ' done'; }
        if (epPart === 'follow') { cls += ' focused'; }
        followBtn.className = cls;
        followBtn.textContent = followBusy ? 'در حال انجام...' : (followed ? 'دنبال شده' : 'دنبال کردن');
    }

    function toggleFollow() {
        if (!currentShow || followBusy) { return; }
        var cfg = window.__CVP_TV_CONFIG__ || {};
        if (!cfg.token || !cfg.repo || !cfg.workflow) { return; }
        var show = currentShow;
        var key = normUrl(show.url);
        var action = isFollowed(show) ? 'unfollow' : 'follow';
        followBusy = true;

        /* Remember the pending state: the workflow run may sit in the queue for a
           while, and a refresh must not flip the button back to the old state. */
        var prevPending = pendingFollows[key];
        pendingFollows[key] = { action: action, at: new Date().getTime() };
        savePendingFollows();
        updateFollowButton();

        var apiUrl = 'https://api.github.com/repos/' + cfg.repo +
            '/actions/workflows/' + cfg.workflow + '/dispatches';
        var body = JSON.stringify({
            ref: cfg.ref || 'main',
            inputs: {
                action: action,
                url: show.url || '',
                show: show.title || '',
                episode: ''
            }
        });

        var rollback = function () {
            if (prevPending) { pendingFollows[key] = prevPending; }
            else { delete pendingFollows[key]; }
            savePendingFollows();
        };

        var xhr = new XMLHttpRequest();
        xhr.open('POST', apiUrl, true);
        xhr.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
        xhr.setRequestHeader('Accept', 'application/vnd.github+json');
        xhr.setRequestHeader('Content-Type', 'application/json');
        if ('timeout' in xhr) { xhr.timeout = 20000; }
        xhr.onload = function () {
            followBusy = false;
            if (xhr.status < 200 || xhr.status >= 300) { rollback(); }
            updateFollowButton();
        };
        xhr.onerror = function () { followBusy = false; rollback(); updateFollowButton(); };
        if ('ontimeout' in xhr) {
            xhr.ontimeout = function () { followBusy = false; rollback(); updateFollowButton(); };
        }
        xhr.send(body);
    }

    function renderShows() {
        showsGrid.innerHTML = '';
        showsCount.textContent = shows.length ? (shows.length + ' سریال') : '';

        if (!shows.length) {
            var empty = document.createElement('div');
            empty.className = 'ns-empty';
            empty.textContent = 'سریالی یافت نشد';
            showsGrid.appendChild(empty);
            return;
        }

        for (var i = 0; i < shows.length; i++) {
            (function (idx) {
                var show = shows[idx];
                var card = document.createElement('div');
                card.className = 'ns-card';
                card.setAttribute('data-index', idx);

                var inner = document.createElement('div');
                inner.className = 'ns-card-inner';

                if (show.image) {
                    var img = document.createElement('img');
                    img.className = 'ns-poster';
                    img.alt = '';
                    img.onerror = function () {
                        if (img.parentNode) { img.parentNode.removeChild(img); }
                        inner.insertBefore(makePlaceholder(show.title), inner.firstChild);
                    };
                    img.src = show.image;
                    inner.appendChild(img);
                } else {
                    inner.appendChild(makePlaceholder(show.title));
                }

                var name = document.createElement('div');
                name.className = 'ns-name';
                name.textContent = show.title;
                inner.appendChild(name);

                card.appendChild(inner);
                card.addEventListener('click', function () { selectShow(idx); });
                showsGrid.appendChild(card);
            })(i);
        }

        showIndex = 0;
        applyShowFocus();
    }

    function applyShowFocus() {
        if (!shows.length) { return; }
        var items = showsGrid.children;
        for (var i = 0; i < items.length; i++) {
            items[i].className = (i === showIndex) ? 'ns-card focused' : 'ns-card';
        }
        ensureVisible(showsGrid, items[showIndex]);
    }

    function selectShow(idx) {
        if (!shows[idx]) { return; }
        currentShow = shows[idx];
        epIndex = 0;
        epPart = 'row';
        renderEpisodes();
        showView('episodes');
        applyEpFocus();
    }

    function renderEpisodes() {
        episodesList.innerHTML = '';
        dlStates = {};
        dlButtons = {};

        var eps = (currentShow && currentShow.episodes) ? currentShow.episodes : [];
        episodesTitle.textContent = currentShow ? currentShow.title : '';
        episodesCount.textContent = eps.length ? (eps.length + ' قسمت') : '';

        if (!eps.length) {
            var empty = document.createElement('div');
            empty.className = 'ns-empty';
            empty.textContent = 'قسمتی یافت نشد';
            episodesList.appendChild(empty);
            return;
        }

        for (var i = 0; i < eps.length; i++) {
            (function (idx) {
                var ep = eps[idx];
                var stream = pickStream(ep);
                var playable = !!(ep.streams && ep.streams.length);

                var item = document.createElement('div');
                item.className = 'ns-ep' + (playable ? '' : ' disabled');
                item.setAttribute('data-index', idx);

                var title = document.createElement('span');
                title.className = 'ns-ep-title';
                title.textContent = ep.title || ('قسمت ' + (idx + 1));
                item.appendChild(title);

                if (!playable) {
                    var tag = document.createElement('span');
                    tag.className = 'ns-ep-tag';
                    tag.textContent = 'بدون لینک پخش';
                    item.appendChild(tag);
                }

                if (canDownload(stream)) {
                    var lib = findLibraryItem(stream);
                    dlStates[idx] = lib ? 'done' : 'idle';

                    var btn = document.createElement('button');
                    btn.className = 'ns-dl';
                    btn.setAttribute('type', 'button');
                    btn.setAttribute('data-index', idx);
                    btn.textContent = dlLabel(dlStates[idx]);
                    btn.addEventListener('click', function (e) {
                        if (e && e.stopPropagation) { e.stopPropagation(); }
                        requestDownload(idx);
                    });
                    item.appendChild(btn);
                    dlButtons[idx] = btn;
                } else {
                    dlStates[idx] = 'none';
                }

                item.addEventListener('click', function () { playEpisode(idx); });
                episodesList.appendChild(item);
            })(i);
        }
    }

    function updateDlButton(idx) {
        var btn = dlButtons[idx];
        if (!btn) { return; }
        var st = dlStates[idx] || 'idle';
        var cls = 'ns-dl';
        if (st === 'done') { cls += ' done'; }
        if (st === 'queued') { cls += ' queued'; }
        if (idx === epIndex && epPart === 'dl') { cls += ' focused'; }
        btn.className = cls;
        btn.textContent = dlLabel(st);
    }

    function applyEpFocus() {
        var eps = (currentShow && currentShow.episodes) ? currentShow.episodes : [];
        if (!eps.length) { updateFollowButton(); return; }
        var items = episodesList.children;
        for (var i = 0; i < items.length; i++) {
            var cls = 'ns-ep';
            if (i === epIndex && epPart === 'row') { cls += ' focused'; }
            if (!(eps[i].streams && eps[i].streams.length)) { cls += ' disabled'; }
            items[i].className = cls;

            var btn = dlButtons[i];
            if (btn) {
                var st = dlStates[i] || 'idle';
                var bcls = 'ns-dl';
                if (st === 'done') { bcls += ' done'; }
                if (st === 'queued') { bcls += ' queued'; }
                if (i === epIndex && epPart === 'dl') { bcls += ' focused'; }
                btn.className = bcls;
            }
        }
        ensureVisible(episodesList, items[epIndex]);
        updateFollowButton();
    }

    function fixEpPart() {
        if (epPart === 'dl' && !dlButtons[epIndex]) { epPart = 'row'; }
    }

    function exitEpisodes() {
        currentShow = null;
        showView('shows');
        applyShowFocus();
    }

    function playEpisode(idx) {
        var eps = (currentShow && currentShow.episodes) ? currentShow.episodes : [];
        var ep = eps[idx];
        if (!ep) { return; }
        var stream = pickStream(ep);
        if (!stream) { return; }
        var lib = findLibraryItem(stream);
        var url = lib ? lib.url : stream;
        if (!url) { return; }
        epIndex = idx;
        showView('player');
        VideoPlayer.stop();
        VideoPlayer.load(url, currentShow.title + ' - ' + (ep.title || ''));
        VideoPlayer.play();
    }

    function requestDownload(idx) {
        var eps = (currentShow && currentShow.episodes) ? currentShow.episodes : [];
        var ep = eps[idx];
        if (!ep) { return; }
        var stream = pickStream(ep);
        if (!canDownload(stream)) { return; }
        var st = dlStates[idx];
        if (st === 'queued' || st === 'done') { return; }

        var cfg = window.__CVP_TV_CONFIG__ || {};
        if (!cfg.token || !cfg.repo || !cfg.workflow) {
            dlStates[idx] = 'error';
            updateDlButton(idx);
            return;
        }

        dlStates[idx] = 'queued';
        updateDlButton(idx);

        var apiUrl = 'https://api.github.com/repos/' + cfg.repo +
            '/actions/workflows/' + cfg.workflow + '/dispatches';
        var body = JSON.stringify({
            ref: cfg.ref || 'main',
            inputs: {
                action: 'download',
                url: stream,
                show: currentShow ? currentShow.title : '',
                episode: ep.title || ''
            }
        });

        var xhr = new XMLHttpRequest();
        xhr.open('POST', apiUrl, true);
        xhr.setRequestHeader('Authorization', 'Bearer ' + cfg.token);
        xhr.setRequestHeader('Accept', 'application/vnd.github+json');
        xhr.setRequestHeader('Content-Type', 'application/json');
        if ('timeout' in xhr) { xhr.timeout = 20000; }
        xhr.onload = function () {
            dlStates[idx] = (xhr.status >= 200 && xhr.status < 300) ? 'queued' : 'error';
            updateDlButton(idx);
        };
        xhr.onerror = function () {
            dlStates[idx] = 'error';
            updateDlButton(idx);
        };
        if ('ontimeout' in xhr) {
            xhr.ontimeout = function () {
                dlStates[idx] = 'error';
                updateDlButton(idx);
            };
        }
        xhr.send(body);
    }

    function exitPlayer() {
        VideoPlayer.stop();
        showView('episodes');
        applyEpFocus();
    }

    function togglePlay() {
        VideoPlayer.togglePlayPause();
        VideoPlayer.showControls();
    }

    function wireButtons() {
        var map = {
            'btn-shows-back': goMenu,
            'btn-eps-back': exitEpisodes,
            'btn-follow': function () { toggleFollow(); },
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

        if (state === 'shows') {
            var n = shows.length;
            if (n > 0) {
                if (k === 37) {
                    if (showIndex > 0) { showIndex--; applyShowFocus(); }
                } else if (k === 39) {
                    if (showIndex < n - 1) { showIndex++; applyShowFocus(); }
                } else if (k === 38) {
                    if (showIndex - COLS >= 0) { showIndex -= COLS; applyShowFocus(); }
                } else if (k === 40) {
                    if (showIndex + COLS < n) { showIndex += COLS; applyShowFocus(); }
                } else if (isEnter) {
                    selectShow(showIndex);
                }
            }
            if (isBack) { e.preventDefault(); goMenu(); }
            if (k >= 37 && k <= 40) { e.preventDefault(); }
        } else if (state === 'episodes') {
            var m = (currentShow && currentShow.episodes) ? currentShow.episodes.length : 0;
            if (epPart === 'follow') {
                if (k === 40 || k === 37) {
                    epPart = 'row';
                    applyEpFocus();
                } else if (isEnter) {
                    toggleFollow();
                }
            } else if (m > 0) {
                if (k === 38) {
                    if (epIndex > 0) {
                        epIndex--;
                        fixEpPart();
                        applyEpFocus();
                    } else if (epPart === 'row') {
                        epPart = 'follow';
                        applyEpFocus();
                    }
                } else if (k === 40) {
                    if (epIndex < m - 1) { epIndex++; fixEpPart(); applyEpFocus(); }
                } else if (k === 39) {
                    if (epPart === 'row' && dlButtons[epIndex]) {
                        epPart = 'dl';
                        applyEpFocus();
                    }
                } else if (k === 37) {
                    if (epPart === 'dl') {
                        epPart = 'row';
                        applyEpFocus();
                    }
                } else if (isEnter) {
                    if (epPart === 'dl') {
                        requestDownload(epIndex);
                    } else {
                        playEpisode(epIndex);
                    }
                }
            }
            if (isBack) { e.preventDefault(); exitEpisodes(); }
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

    function onDomReady(fn) {
        if (document.readyState === 'complete' || document.readyState === 'interactive') {
            fn();
        } else {
            document.addEventListener('DOMContentLoaded', fn, false);
        }
    }

    function init() {
        loadingEl = $('loading');
        errorEl = $('error');
        errorMsgEl = $('error-message');
        showsView = $('shows-view');
        showsGrid = $('shows-grid');
        showsCount = $('shows-count');
        episodesView = $('episodes-view');
        episodesList = $('episodes-list');
        episodesTitle = $('episodes-title');
        episodesCount = $('episodes-count');
        playerView = $('player-view');
        followBtn = $('btn-follow');

        document.title = 'سریال های جدید';

        VideoPlayer.init();
        VideoPlayer.onEnded(exitPlayer);
        VideoPlayer.onStateChanged(function (playing) {
            var b = $('btn-play');
            if (b) { b.textContent = playing ? 'Pause' : 'Play'; }
        });
        wireButtons();
        window.addEventListener('keydown', onKeyDown, false);

        shows = Array.isArray(window.__CVP_NEW_SERIES_INLINE__) ? window.__CVP_NEW_SERIES_INLINE__ : [];
        if (!shows.length) {
            showError('لیستی برای نمایش نیست');
            return;
        }
        renderShows();
        formatUpdatedAt();
        showView('shows');
        loadLibrary();
        loadPendingFollows();
        loadFollows();
        setInterval(function () {
            if (state === 'player') { return; }
            loadFollows();
        }, 12000);
    }

    if (typeof document.addEventListener === 'function') {
        document.addEventListener('DOMContentLoaded', init, false);
    } else {
        window.onload = init;
    }
})();
