/**
 * Zyrex Audios — /audios catalogue controller.
 *
 * The catalogue is served by /api/audios/collection, which mirrors the curated
* TikTok audio collection through the Zyrex API. This file owns the paging cursor,
 * the search/sort state, the chunked grid rendering (ChunkStore) and the video
 * modal with watermark-free downloads.
 */
(function () {
    'use strict';

    var STORE_KEY = 'audios_catalog';
    var CHUNK_SIZE = 12;
    var CACHE_TTL_MS = 15 * 60 * 1000;
    // One catalogue page holds 33 audios, but TikTok's collection feed refuses
    // count values above 30, so each request asks for 30 and the pager slices
    // the merged catalogue into 33-card pages.
    var PAGE_SIZE = 33;
    var UPSTREAM_PAGE_SIZE = 30;
    var GRID_CHUNK_SRC = '/js/chunks/audios-grid.chunk.js?v=3';

    var state = {
        items: [],
        cursor: '0',
        hasMore: false,
        loading: false,
        query: '',
        sort: 'recent',
        page: 1,
        pages: 1,
        source: '',
        lastUpdated: 0,
        statusKey: 'Loading the library…',
        statusVars: null
    };

    var currentVideo = null;
    var downloading = false;
    var gridChunkPromise = null;
    var searchTimer = 0;
    var lastFocusedCard = null;
    var reduceMotion = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    function $(id) { return document.getElementById(id); }

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    // The language packs key off the English source copy, so every user-facing
    // string below goes through the same translate() the rest of the site uses.
    function t(text, vars) {
        var i18n = window.ZyrexI18n;
        if (i18n && typeof i18n.format === 'function') return i18n.format(text, vars);
        if (!vars) return text;
        return String(text).replace(/\{(\w+)\}/g, function (match, name) {
            return Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match;
        });
    }

    function notify(title, message, type) {
        if (typeof window.showToast === 'function') {
            window.showToast(escapeHtml(t(title)), escapeHtml(message ? t(message) : ''), type || 'success');
            return;
        }
        var container = $('audiosNotice');
        if (!container) {
            container = document.createElement('div');
            container.id = 'audiosNotice';
            container.className = 'au-notice';
            document.body.appendChild(container);
        }
        container.textContent = t(title) + (message ? ' — ' + t(message) : '');
        container.hidden = false;
        clearTimeout(container.__timer);
        container.__timer = setTimeout(function () { container.hidden = true; }, 4200);
    }

    function setStatus(message, vars) {
        state.statusKey = message || state.statusKey;
        state.statusVars = vars || null;
        var status = $('audiosStatus');
        if (status) status.textContent = t(state.statusKey, state.statusVars);
    }

    function hideLoader() {
        var loader = $('audios-loader');
        if (!loader) return;
        loader.classList.add('fade-out');
        setTimeout(function () {
            if (loader && loader.parentNode) loader.parentNode.removeChild(loader);
        }, 500);
    }

    function loadGridChunk() {
        if (window.renderAudiosGridChunked) return Promise.resolve();
        if (gridChunkPromise) return gridChunkPromise;
        if (window.ZyrexChunkStore && typeof window.ZyrexChunkStore.loadScriptChunk === 'function') {
            gridChunkPromise = window.ZyrexChunkStore.loadScriptChunk(GRID_CHUNK_SRC, 'audios-grid-chunk');
        } else {
            gridChunkPromise = new Promise(function (resolve, reject) {
                var script = document.createElement('script');
                script.src = GRID_CHUNK_SRC;
                script.async = true;
                script.onload = function () { resolve(); };
                script.onerror = function () { reject(new Error('chunk load failed')); };
                document.head.appendChild(script);
            });
        }
        return gridChunkPromise;
    }

    function normaliseItems(list) {
        if (!Array.isArray(list)) return [];
        return list.filter(function (item) {
            return item && item.id && item.url;
        });
    }

    /* ── Cache ───────────────────────────────────────────────────────────── */

    function hydrateCache() {
        var store = window.ZyrexChunkStore;
        if (!store || typeof store.getCatalogMeta !== 'function') return false;
        var meta = store.getCatalogMeta(STORE_KEY);
        if (!meta || !meta.total || !meta.totalChunks) return false;
        var items = [];
        for (var index = 1; index <= meta.totalChunks; index++) {
            var chunk = store.getChunk(STORE_KEY, index);
            if (Array.isArray(chunk)) items = items.concat(chunk);
        }
        items = normaliseItems(items);
        if (!items.length) return false;
        state.items = mergeItems([], items);
        render();
        setStatus('Showing the saved library while we refresh it…');
        return true;
    }

    function persistCache() {
        var store = window.ZyrexChunkStore;
        if (!store || typeof store.storeCatalogChunks !== 'function' || !state.items.length) return;
        try {
            store.storeCatalogChunks(STORE_KEY, state.items, CHUNK_SIZE, CACHE_TTL_MS);
        } catch (error) {
            console.warn('[Audios] cache write failed', error && error.message);
        }
    }

    function mergeItems(current, incoming) {
        var seen = new Set();
        var merged = [];
        current.concat(incoming).forEach(function (item) {
            if (!item || !item.id || seen.has(item.id)) return;
            seen.add(item.id);
            merged.push(item);
        });
        return merged;
    }

    /* ── Data ────────────────────────────────────────────────────────────── */

    function fetchPage(cursor, force) {
        var url = '/api/audios/collection?cursor=' + encodeURIComponent(cursor || '0') + '&count=' + UPSTREAM_PAGE_SIZE;
        if (force) url += '&refresh=1';
        return fetch(url, {
            headers: { Accept: 'application/json' },
            credentials: 'same-origin'
        }).then(function (response) {
            return response.json().catch(function () { return null; }).then(function (payload) {
                if (!response.ok || !payload || payload.success !== true) {
                    throw new Error((payload && payload.error) || 'The audios catalogue could not be loaded.');
                }
                return payload;
            });
        });
    }

    function applyPayload(payload, replace) {
        var incoming = normaliseItems(payload.items);
        state.items = replace ? mergeItems([], incoming) : mergeItems(state.items, incoming);
        state.cursor = payload.cursor || '';
        state.hasMore = payload.hasMore === true && Boolean(state.cursor);
        state.source = payload.source || state.source;
        state.lastUpdated = Date.now();
    }

    function loadFirstPage(force) {
        if (state.loading) return Promise.resolve();
        state.loading = true;
        setRefreshBusy(true);
        renderSkeletons();
        return fetchPage('0', force).then(function (payload) {
            applyPayload(payload, true);
            render();
            persistCache();
            setStatus(payload.stale ? 'Showing a saved copy — refresh is taking longer than usual.' : 'Updated just now.');
            // Pages past the first only matter for the pager, so the rest of the
            // collection is collected in the background and the grid keeps
            // showing whatever is already available.
            fillRemainingPages();
        }).catch(function (error) {
            if (state.items.length) {
                render();
                setStatus('Showing the saved library — refresh failed.');
            } else {
                renderLoadError(error.message);
            }
        }).finally(function () {
            state.loading = false;
            setRefreshBusy(false);
            hideLoader();
        });
    }

    // Fills the pager without blocking the first paint: each extra page is
    // merged into the catalogue, re-rendered and cached as it arrives.
    function fillRemainingPages() {
        if (state.filling) return;
        state.filling = true;
        var guard = 0;
        function next() {
            if (!state.hasMore || !state.cursor || guard++ >= 40) {
                state.filling = false;
                return;
            }
            return fetchPage(state.cursor, false).then(function (payload) {
                applyPayload(payload, false);
                render();
                persistCache();
                return next();
            }).catch(function () {
                state.filling = false;
                setStatus('Some pages could not be loaded. Try refreshing.');
            });
        }
        next();
    }

    /* ── Rendering ───────────────────────────────────────────────────────── */

    function visibleItems() {
        var query = state.query.trim().toLowerCase();
        var items = state.items.filter(function (item) {
            if (!query) return true;
            var author = item.author || {};
            var haystack = [
                item.title, item.description,
                author.username, author.nickname,
                item.music && item.music.title,
                item.music && item.music.author
            ].join(' ').toLowerCase();
            return haystack.indexOf(query) !== -1;
        });
        var sort = state.sort;
        if (sort === 'popular') {
            items.sort(function (a, b) { return ((b.stats && b.stats.views) || 0) - ((a.stats && a.stats.views) || 0); });
        } else if (sort === 'az') {
            items.sort(function (a, b) { return String(a.title || '').localeCompare(String(b.title || '')); });
        }
        // 'recent' preserves the TikTok collection order (most recently saved first).
        return items;
    }

    // Numbers roll up from their previous value instead of snapping, which
    // makes the capsule feel alive on the first load and after each refresh.
    function setCount(el, value, format) {
        if (!el) return;
        var target = Number(value) || 0;
        var current = Number(el.dataset.auValue || 0);
        el.dataset.auValue = String(target);
        if (current === target || reduceMotion || typeof window.requestAnimationFrame !== 'function') {
            el.textContent = format(target);
            return;
        }
        var started = 0;
        var duration = 760;
        function step(now) {
            if (!started) started = now;
            var progress = Math.min(1, (now - started) / duration);
            var eased = 1 - Math.pow(1 - progress, 3);
            el.textContent = format(Math.round(current + (target - current) * eased));
            if (progress < 1) window.requestAnimationFrame(step);
        }
        window.requestAnimationFrame(step);
    }

    function updateStats() {
        var creators = {};
        var views = 0;
        state.items.forEach(function (item) {
            var handle = item.author && item.author.username;
            if (handle) creators[handle.toLowerCase()] = true;
            views += (item.stats && item.stats.views) || 0;
        });
        setCount($('audiosStatCount'), state.items.length, function (n) { return String(n); });
        setCount($('audiosStatCreators'), Object.keys(creators).length, function (n) { return String(n); });
        setCount($('audiosStatViews'), views, function (n) { return n.toLocaleString('en-US'); });
    }

    function setupReveal() {
        if (reduceMotion || typeof IntersectionObserver !== 'function') return;
        var targets = document.querySelectorAll('.au-stats, .au-toolbar, .au-meta');
        if (!targets.length) return;
        var revealAll = function () {
            Array.prototype.forEach.call(targets, function (el) {
                el.classList.add('is-visible');
            });
        };
        var observer = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (!entry.isIntersecting) return;
                entry.target.classList.add('is-visible');
                observer.unobserve(entry.target);
            });
        }, { threshold: 0.08, rootMargin: '0px 0px -6% 0px' });
        Array.prototype.forEach.call(targets, function (el) {
            el.classList.add('au-reveal');
            observer.observe(el);
        });
        // Never leave a section hidden if the observer cannot fire (printing,
        // instant scroll restoration, an embedded webview).
        setTimeout(revealAll, 1400);
    }

    // Page numbers stay readable on long catalogues: first, last, the current
    // page and its neighbours, with an ellipsis where the list is skipped.
    function pageWindow(current, total) {
        if (total <= 7) {
            var all = [];
            for (var index = 1; index <= total; index++) all.push(index);
            return all;
        }
        var pages = [1];
        var start = Math.max(2, current - 1);
        var end = Math.min(total - 1, current + 1);
        if (start > 2) pages.push('gap-start');
        for (var page = start; page <= end; page++) pages.push(page);
        if (end < total - 1) pages.push('gap-end');
        pages.push(total);
        return pages;
    }

    function renderPager(total, pages) {
        var pager = $('audiosPager');
        if (!pager) return;
        if (pages <= 1) {
            pager.hidden = true;
            pager.innerHTML = '';
            return;
        }
        var markup = '<button type="button" class="au-page au-page-step" data-page="' + (state.page - 1) + '"' +
            (state.page === 1 ? ' disabled' : '') + ' aria-label="' + escapeHtml(t('Previous page')) + '">' +
            '<i class="fas fa-chevron-left" aria-hidden="true"></i></button>';
        pageWindow(state.page, pages).forEach(function (entry) {
            if (typeof entry === 'string') {
                markup += '<span class="au-page-gap" aria-hidden="true">&hellip;</span>';
                return;
            }
            markup += '<button type="button" class="au-page' + (entry === state.page ? ' active' : '') + '" data-page="' + entry + '"' +
                (entry === state.page ? ' aria-current="page"' : '') +
                ' aria-label="' + escapeHtml(t('Go to page {n}', { n: entry })) + '">' + entry + '</button>';
        });
        markup += '<button type="button" class="au-page au-page-step" data-page="' + (state.page + 1) + '"' +
            (state.page === pages ? ' disabled' : '') + ' aria-label="' + escapeHtml(t('Next page')) + '">' +
            '<i class="fas fa-chevron-right" aria-hidden="true"></i></button>';
        pager.innerHTML = markup;
        pager.hidden = false;
    }

    function goToPage(page) {
        var total = visibleItems().length;
        var pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
        var target = Math.min(Math.max(1, page), pages);
        if (target === state.page) return;
        state.page = target;
        render();
        var anchor = $('audiosGrid');
        if (anchor) {
            var top = anchor.getBoundingClientRect().top + window.pageYOffset - 110;
            if (window.scrollY > top || window.scrollY < top - 400) {
                window.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
            }
        }
    }

    function render() {
        var grid = $('audiosGrid');
        if (!grid) return;
        var all = visibleItems();
        var pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE));
        if (state.page > pages) state.page = pages;
        if (state.page < 1) state.page = 1;
        state.pages = pages;
        var startIndex = (state.page - 1) * PAGE_SIZE;
        var from = all.length ? startIndex + 1 : 0;
        var to = Math.min(all.length, startIndex + PAGE_SIZE);
        var items = all.slice(startIndex, to);

        var empty = $('audiosEmpty');
        var shown = $('audiosShown');
        if (shown) {
            shown.textContent = all.length
                ? t('Showing {from}–{to} of {total} audios', { from: from, to: to, total: all.length })
                : t('Showing 0 audios');
        }
        if (empty) empty.hidden = all.length > 0;

        loadGridChunk().then(function () {
            if (typeof window.renderAudiosGridChunked !== 'function') return;
            window.renderAudiosGridChunked(grid, items, {
                onComplete: function () {
                    grid.setAttribute('aria-busy', 'false');
                }
            });
        }).catch(function (error) {
            console.error('[Audios] grid chunk failed', error);
            grid.innerHTML = '<p class="au-grid-error">The audios grid could not be displayed. Reload the page.</p>';
            grid.setAttribute('aria-busy', 'false');
        });

        renderPager(all.length, pages);
        updateStats();
        if (state.lastUpdated) {
            var minutes = Math.max(0, Math.round((Date.now() - state.lastUpdated) / 60000));
            if (minutes >= 2) setStatus('Updated {n} min ago', { n: minutes });
        }
    }

    function renderSkeletons() {
        var grid = $('audiosGrid');
        if (!grid || state.items.length) return;
        var markup = '';
        for (var index = 0; index < 8; index++) {
            markup += '<div class="au-card au-skeleton" aria-hidden="true">' +
                '<div class="au-card-media"><span class="au-skeleton-block"></span></div>' +
                '<div class="au-card-body"><span class="au-skeleton-line"></span><span class="au-skeleton-line short"></span></div>' +
                '</div>';
        }
        grid.innerHTML = markup;
        grid.setAttribute('aria-busy', 'true');
    }

    function renderLoadError(message) {
        var grid = $('audiosGrid');
        if (grid) {
            grid.innerHTML = '<div class="au-grid-error">' +
                '<i class="fas fa-triangle-exclamation" aria-hidden="true"></i>' +
                '<h2>The library is taking a break</h2>' +
                '<p>' + escapeHtml(message || 'The audios catalogue could not be loaded.') + '</p>' +
                '<button type="button" class="au-btn au-btn-ghost" id="audiosRetry">' +
                '<i class="fas fa-rotate" aria-hidden="true"></i> <span>Try again</span></button>' +
                '</div>';
            var retry = $('audiosRetry');
            if (retry) retry.addEventListener('click', function () { loadFirstPage(true); });
            grid.setAttribute('aria-busy', 'false');
        }
        setStatus('Could not load the library.');
    }

    function setRefreshBusy(busy) {
        var button = $('audiosRefresh');
        if (!button) return;
        button.classList.toggle('is-busy', Boolean(busy));
        button.disabled = Boolean(busy);
    }

    /* ── Modal ───────────────────────────────────────────────────────────── */

    function findItem(id) {
        for (var index = 0; index < state.items.length; index++) {
            if (state.items[index].id === id) return state.items[index];
        }
        return null;
    }

    function formatCount(value) {
        var number = Number(value);
        if (!Number.isFinite(number) || number <= 0) return '0';
        return number.toLocaleString('en-US');
    }

    function setPlayerHint(message) {
        var hint = $('auPlayerHint');
        if (hint) hint.textContent = t(message);
    }

    // Previews run entirely on TikTok's own player: it always has a working
    // play/pause control and the right codec for the clip. Nothing of ours is
    // buffered, so closing the modal (which drops the iframe) silences it.
    function mountPlayer(item) {
        var frame = $('auPlayerFrame');
        if (!frame || !item) return;
        frame.innerHTML = '<iframe class="au-player-embed" src="https://www.tiktok.com/player/v1/' + encodeURIComponent(item.id) +
            '?autoplay=1&music_info=1&description=1&rel=0" title="' + escapeHtml(item.title || 'Zyrex audio') +
            '" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe>';
        setPlayerHint('Playing in the TikTok player.');
    }

    function stopPlayer() {
        var frame = $('auPlayerFrame');
        if (!frame) return;
        // Replacing the node is what actually stops the audio; an iframe that is
        // merely hidden keeps playing.
        frame.innerHTML = '';
        setPlayerHint('Press play to stream this audio.');
    }

    function openAudio(id) {
        var item = findItem(id);
        if (!item) return;
        var modal = $('audiosModal');
        if (!modal) return;
        currentVideo = item;
        mountPlayer(item);
        var avatar = $('auModalAvatar');
        if (avatar) {
            avatar.src = (item.author && item.author.avatar) || '/assets/default-avatar.png';
            avatar.onerror = function () { this.onerror = null; this.src = '/assets/default-avatar.png'; };
        }
        var nick = $('auModalNick');
        if (nick) {
            var name = (item.author && item.author.nickname) || 'Zyrex';
            var handle = (item.author && item.author.username) || '';
            nick.textContent = handle ? name + ' · @' + handle : name;
        }
        var music = $('auModalMusic');
        if (music) music.textContent = (item.music && item.music.title) || '';
        var title = $('auModalTitle');
        if (title) title.textContent = item.title || 'Zyrex audio';
        var desc = $('auModalDesc');
        if (desc) desc.textContent = item.description || item.title || '';
        var stats = item.stats || {};
        if ($('auStatViews')) $('auStatViews').textContent = formatCount(stats.views);
        if ($('auStatLikes')) $('auStatLikes').textContent = formatCount(stats.likes);
        if ($('auStatComments')) $('auStatComments').textContent = formatCount(stats.comments);
        if ($('auStatSaves')) $('auStatSaves').textContent = formatCount(stats.saves);
        var link = $('auTikTokLink');
        if (link) {
            link.href = item.url || '#';
            link.style.display = item.url ? '' : 'none';
        }
        resetDownloadRows();
        modal.hidden = false;
        document.body.classList.add('au-modal-open');
        var closeButton = $('auModalClose');
        if (closeButton && typeof closeButton.focus === 'function') {
            try { closeButton.focus({ preventScroll: true }); } catch (_) { closeButton.focus(); }
        }
        if (window.history && window.history.replaceState) {
            window.history.replaceState(null, '', '#audio=' + encodeURIComponent(item.id));
        }
        logEvent('view', item);
    }

    function closeAudio() {
        var modal = $('audiosModal');
        if (!modal || modal.hidden) return;
        modal.hidden = true;
        afterClose();
    }

    function afterClose() {
        currentVideo = null;
        stopPlayer();
        document.body.classList.remove('au-modal-open');
        resetDownloadRows();
        if (window.history && window.history.replaceState) {
            window.history.replaceState(null, '', window.location.pathname + window.location.search);
        }
        if (lastFocusedCard && typeof lastFocusedCard.focus === 'function') {
            lastFocusedCard.focus({ preventScroll: true });
        }
        lastFocusedCard = null;
    }

    function logEvent(kind, item) {
        if (!item) return;
        var payload = JSON.stringify({
            event: kind,
            video: {
                id: item.id,
                title: item.title,
                author: (item.author && item.author.username) || '',
                url: item.url,
                cover: item.thumbnail || ''
            }
        });
        try {
            fetch('/api/audios/log', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: payload,
                credentials: 'same-origin',
                keepalive: true
            }).catch(function () { /* logging is best-effort */ });
        } catch (_) { /* keepalive is not supported everywhere */ }
    }

    /* ── Download ────────────────────────────────────────────────────────── */

    function downloadRow(format) {
        return document.querySelector('.au-dl[data-au-format="' + format + '"]');
    }

    // Each method row owns its own progress strip, so the visitor can see which
    // of the two downloads is running without a second floating progress block.
    function setRowState(format, state, ratio) {
        var row = downloadRow(format);
        if (!row) return;
        var bar = row.querySelector('.au-dl-bar span');
        var go = row.querySelector('.au-dl-go');
        var sub = row.querySelector('.au-dl-text span');
        if (sub && !row.dataset.sub) row.dataset.sub = sub.textContent;
        row.classList.toggle('is-active', state === 'active');
        row.classList.toggle('is-done', state === 'done');
        if (bar) {
            var width = state === 'idle' ? 0 : (Number.isFinite(ratio) && ratio >= 0 ? Math.round(ratio * 100) : 32);
            bar.style.width = width + '%';
        }
        if (go) {
            go.innerHTML = state === 'active'
                ? '<i class="fas fa-circle-notch fa-spin" aria-hidden="true"></i>'
                : state === 'done'
                    ? '<i class="fas fa-check" aria-hidden="true"></i>'
                    : '<i class="fas fa-download" aria-hidden="true"></i>';
        }
        if (sub) {
            sub.textContent = state === 'active'
                ? (Number.isFinite(ratio) && ratio >= 0 ? t('Downloading… {n}%', { n: Math.round(ratio * 100) }) : t('Downloading…'))
                : state === 'done'
                    ? t('Saved to your device')
                    : row.dataset.sub;
        }
    }

    function resetDownloadRows() {
        setRowState('video', 'idle', 0);
        setRowState('audio', 'idle', 0);
    }

    function filenameFromDisposition(value) {
        var header = String(value || '');
        var utf = header.match(/filename\*=UTF-8''([^;]+)/i);
        if (utf) {
            try { return decodeURIComponent(utf[1].trim()); } catch (_) { /* fall through */ }
        }
        var plain = header.match(/filename="?([^";]+)"?/i);
        return plain ? plain[1].trim() : '';
    }

    function fallbackFilename(item, format) {
        var author = ((item.author && item.author.username) || 'tiktok').replace(/[^A-Za-z0-9._-]+/g, '');
        return 'zyrex-audios-' + (author || 'clip') + '-' + item.id + (format === 'audio' ? '.mp3' : '.mp4');
    }

    function readWithProgress(response, onProgress) {
        var total = Number(response.headers.get('Content-Length')) || 0;
        if (!response.body || typeof response.body.getReader !== 'function') {
            return response.blob().then(function (blob) {
                onProgress(1);
                return blob;
            });
        }
        var reader = response.body.getReader();
        var chunks = [];
        var received = 0;
        function pump() {
            return reader.read().then(function (result) {
                if (result.done) {
                    onProgress(1);
                    var type = response.headers.get('Content-Type') || 'application/octet-stream';
                    return new Blob(chunks, { type: type });
                }
                chunks.push(result.value);
                received += result.value.length;
                onProgress(total > 0 ? received / total : -1);
                return pump();
            });
        }
        return pump();
    }

    function saveBlob(blob, filename) {
        var objectUrl = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = objectUrl;
        link.download = filename;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(objectUrl); }, 15000);
    }

    function setDownloadBusy(busy) {
        ['auDownloadVideo', 'auDownloadAudio'].forEach(function (id) {
            var button = $(id);
            if (!button) return;
            button.disabled = busy;
        });
    }

    function downloadAudio(format) {
        var item = currentVideo;
        if (!item || downloading) return;
        downloading = true;
        setDownloadBusy(true);
        setRowState(format, 'active', 0);
        var params = new URLSearchParams({
            url: item.url || '',
            id: item.id,
            author: (item.author && item.author.username) || '',
            title: item.title || '',
            cover: item.thumbnail || '',
            format: format,
            download: '1'
        });
        fetch('/api/audios/download?' + params.toString(), { credentials: 'same-origin' })
            .then(function (response) {
                var type = response.headers.get('Content-Type') || '';
                if (!response.ok || /application\/json/i.test(type)) {
                    return response.json().catch(function () { return null; }).then(function (payload) {
                        throw new Error((payload && payload.error) || 'The download could not be prepared.');
                    });
                }
                return readWithProgress(response, function (ratio) {
                    setRowState(format, 'active', ratio);
                }).then(function (blob) {
                    var filename = filenameFromDisposition(response.headers.get('Content-Disposition')) || fallbackFilename(item, format);
                    saveBlob(blob, filename);
                    setRowState(format, 'done', 1);
                    notify('Download started', filename, 'success');
                });
            })
            .catch(function (error) {
                setRowState(format, 'idle', 0);
                notify('Download failed', error.message || 'Try again in a moment.', 'error');
            })
            .finally(function () {
                downloading = false;
                setDownloadBusy(false);
                setTimeout(function () {
                    var row = downloadRow(format);
                    if (row && row.classList.contains('is-done')) setRowState(format, 'idle', 0);
                }, 3200);
            });
    }

    /* ── Events ──────────────────────────────────────────────────────────── */

    function bindEvents() {
        var grid = $('audiosGrid');
        if (grid) {
            grid.addEventListener('click', function (event) {
                if (event.target.closest('[data-au-stop]')) return;
                var card = event.target.closest('.au-card[data-audio-id]');
                if (!card) return;
                lastFocusedCard = card;
                openAudio(card.getAttribute('data-audio-id'));
            });
            grid.addEventListener('keydown', function (event) {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                var card = event.target.closest('.au-card[data-audio-id]');
                if (!card) return;
                event.preventDefault();
                lastFocusedCard = card;
                openAudio(card.getAttribute('data-audio-id'));
            });
        }

        var search = $('audiosSearch');
        var clear = $('audiosSearchClear');
        if (search) {
            search.addEventListener('input', function () {
                state.query = search.value || '';
                if (clear) clear.hidden = !state.query;
                clearTimeout(searchTimer);
                searchTimer = setTimeout(render, 140);
            });
        }
        if (clear) {
            clear.addEventListener('click', function () {
                if (!search) return;
                search.value = '';
                state.query = '';
                state.page = 1;
                clear.hidden = true;
                render();
                search.focus();
            });
        }

        var sortGroup = $('audiosSort');
        if (sortGroup) {
            sortGroup.addEventListener('click', function (event) {
                var button = event.target.closest('button[data-sort]');
                if (!button) return;
                state.sort = button.getAttribute('data-sort') || 'recent';
                state.page = 1;
                Array.prototype.forEach.call(sortGroup.querySelectorAll('button'), function (item) {
                    item.classList.toggle('active', item === button);
                });
                render();
            });
        }

        var refresh = $('audiosRefresh');
        if (refresh) refresh.addEventListener('click', function () { loadFirstPage(true); });

        var pager = $('audiosPager');
        if (pager) {
            pager.addEventListener('click', function (event) {
                var button = event.target.closest('button[data-page]');
                if (!button || button.disabled) return;
                goToPage(Number(button.getAttribute('data-page')));
            });
        }

        var reset = $('audiosResetSearch');
        if (reset) {
            reset.addEventListener('click', function () {
                state.query = '';
                state.page = 1;
                if (search) search.value = '';
                if (clear) clear.hidden = true;
                render();
            });
        }

        // Nothing but the close button ends the player: the veil is inert, so a
        // stray click can never dismiss it.
        var close = $('auModalClose');
        if (close) close.addEventListener('click', closeAudio);
        var downloadVideo = $('auDownloadVideo');
        if (downloadVideo) downloadVideo.addEventListener('click', function () { downloadAudio('video'); });
        var downloadOnlyAudio = $('auDownloadAudio');
        if (downloadOnlyAudio) downloadOnlyAudio.addEventListener('click', function () { downloadAudio('audio'); });
        var copy = $('auCopyLink');
        if (copy) {
            copy.addEventListener('click', function () {
                if (!currentVideo || !currentVideo.url) return;
                copyToClipboard(currentVideo.url).then(function (ok) {
                    notify(ok ? 'Link copied' : 'Copy failed', ok ? currentVideo.url : 'Copy the link from the address bar instead.', ok ? 'success' : 'error');
                });
            });
        }
    }

    function copyToClipboard(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return legacyCopy(text); });
        }
        return Promise.resolve(legacyCopy(text));
    }

    function legacyCopy(text) {
        try {
            var area = document.createElement('textarea');
            area.value = text;
            area.setAttribute('readonly', '');
            area.style.position = 'fixed';
            area.style.opacity = '0';
            document.body.appendChild(area);
            area.select();
            var ok = document.execCommand('copy');
            area.remove();
            return ok;
        } catch (_) {
            return false;
        }
    }

    function openDeepLink() {
        var match = /^#audio=(\d{6,25})$/.exec(window.location.hash || '');
        if (!match) return;
        var item = findItem(match[1]);
        if (item) openAudio(item.id);
    }

    /* ── Boot ────────────────────────────────────────────────────────────── */

    function boot() {
        if (!document.getElementById('audiosGrid')) return;
        var hydrated = hydrateCache();
        if (!state.items.length) renderSkeletons();
        bindEvents();
        setupReveal();
        if (window.ZyrexI18n && typeof window.ZyrexI18n.onChange === 'function') {
            window.ZyrexI18n.onChange(function () {
                render();
                setStatus(state.statusKey, state.statusVars);
            });
        }
        loadGridChunk().catch(function () { /* render() reports this */ });
        if (hydrated) openDeepLink();
        loadFirstPage(false).then(function () {
            openDeepLink();
        });
        // The clock in the status line only moves forward with the page.
        setInterval(function () {
            if (!state.lastUpdated || state.loading) return;
            var minutes = Math.round((Date.now() - state.lastUpdated) / 60000);
            if (minutes >= 2) setStatus('Updated {n} min ago', { n: minutes });
        }, 60000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
})();
