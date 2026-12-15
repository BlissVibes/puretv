/* PureTV for LG webOS — Main TV Application (ES5 compatible for webOS 3.5 - 25) */
(function (global) {
    'use strict';

    var STORAGE_SETTINGS = 'puretv_webos_settings_v1';
    var STORAGE_AUTH = 'puretv_webos_auth_v1';

    var THEMES = [
        { key: 'dark', name: 'Violet Dusk' },
        { key: 'amoled', name: 'Pure Black (OLED)' },
        { key: 'ember', name: 'Ember' },
        { key: 'teal', name: 'Teal Deep' },
        { key: 'forest', name: 'Midnight Forest' }
    ];

    var DEFAULT_SETTINGS = {
        theme: 'dark',
        adBlock: true,
        lowLatency: true,
        showDelay: true,
        reconnectMode: 'realtime', // 'realtime' | 'buffer'
        defaultQuality: 'auto',
        chatOpen: true,
        chatSize: 'md'
    };

    // Channels that must never appear anywhere on the Home screen, even as the top channel.
    var HOME_BLOCKED = { zackrawrr: true, keemstar: true };

    // Built-in default follow / recommended list, shown on Home whenever any are live.
    var CURATED_LOGINS = [
        'hasanabi', 'willneff', 'pokelawls', 'jerma985', 'enemycharlie', 'carolinekwan',
        'qtcinderella', 'maya', 'ariathome', 'thestockguy', 'cringechin', 'cyr',
        'northernlion', 'xqc', 'timthetatman', 'caseoh_', 'michaelreeves', 'ludwig',
        'squeex', 'valkyrae', 'fanfan', 'fuslie', 'vanillamace', 'centralcommittee',
        'austinshow', 'jynxzi', 'tfue', 'illojuan', 'supertf', 'paymoneywubby',
        'cohhcarnage', 'extraemily', 'blau', 'myth', 'botezlive', 'peachjars',
        'shroud', 'summit1g', 'meesterkeem'
    ];

    function filterHome(list, alreadyShown) {
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var login = (list[i].userLogin || '').toLowerCase();
            if (HOME_BLOCKED[login]) continue;
            if (alreadyShown && alreadyShown[login]) continue;
            if (alreadyShown) alreadyShown[login] = true;
            out.push(list[i]);
        }
        return out;
    }

    var settings = loadJson(STORAGE_SETTINGS, DEFAULT_SETTINGS);
    var auth = loadJson(STORAGE_AUTH, null);
    var currentRoute = 'home';
    var routeHistory = [];
    var liveFeedList = [];
    var loginPollTimer = null;
    var toastTimer = null;
    var lastFeedLoadedAt = 0;

    function loadJson(key, fallback) {
        try {
            var raw = localStorage.getItem(key);
            if (!raw) return cloneObj(fallback);
            var parsed = JSON.parse(raw);
            if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
                var merged = cloneObj(fallback);
                var ks = Object.keys(parsed);
                for (var i = 0; i < ks.length; i++) merged[ks[i]] = parsed[ks[i]];
                return merged;
            }
            return parsed;
        } catch (e) {
            return cloneObj(fallback);
        }
    }

    function cloneObj(o) {
        if (!o || typeof o !== 'object') return o;
        var out = {};
        var ks = Object.keys(o);
        for (var i = 0; i < ks.length; i++) out[ks[i]] = o[ks[i]];
        return out;
    }

    function saveSettings() {
        try { localStorage.setItem(STORAGE_SETTINGS, JSON.stringify(settings)); } catch (e) {}
    }

    function saveAuth() {
        try {
            if (auth) localStorage.setItem(STORAGE_AUTH, JSON.stringify(auth));
            else localStorage.removeItem(STORAGE_AUTH);
        } catch (e) {}
        updateAccountNav();
    }

    function applyTheme(key) {
        document.body.setAttribute('data-theme', key || 'dark');
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function formatCount(n) {
        if (!n) return '0';
        if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
        if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
        return String(n);
    }

    function formatDuration(sec) {
        sec = Math.max(0, Math.floor(sec || 0));
        var h = Math.floor(sec / 3600);
        var m = Math.floor((sec % 3600) / 60);
        var s = sec % 60;
        var mm = m < 10 && h > 0 ? ('0' + m) : String(m);
        var ss = s < 10 ? ('0' + s) : String(s);
        return h > 0 ? (h + ':' + mm + ':' + ss) : (mm + ':' + ss);
    }

    function toast(msg) {
        var t = document.getElementById('toast');
        if (!t) return;
        t.textContent = msg;
        t.classList.remove('hidden');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.classList.add('hidden'); }, 3000);
    }

    function updateAccountNav() {
        var lbl = document.getElementById('nav-account-label');
        if (!lbl) return;
        lbl.textContent = (auth && auth.displayName) ? auth.displayName : 'Sign In';
    }

    function setActiveNav(route) {
        var items = document.querySelectorAll('#nav-rail .nav-item');
        for (var i = 0; i < items.length; i++) {
            var r = items[i].getAttribute('data-nav');
            if (r === route) items[i].classList.add('active');
            else items[i].classList.remove('active');
        }
    }

    function screenEl() { return document.getElementById('screen-container'); }

    function renderStreamCards(streams, container) {
        var grid = document.createElement('div');
        grid.className = 'card-grid';
        for (var i = 0; i < streams.length; i++) {
            (function (s) {
                var card = document.createElement('div');
                card.className = 'stream-card';
                var inner = document.createElement('div');
                inner.className = 'stream-card-inner focusable';
                inner.setAttribute('tabindex', '0');
                inner.innerHTML =
                    '<div class="thumb-box">' +
                        (s.thumbnailUrl ? '<img src="' + escapeHtml(s.thumbnailUrl) + '" alt="">' : '') +
                        '<div class="thumb-scrim"></div>' +
                        '<span class="card-live-badge">LIVE</span>' +
                        '<span class="card-viewers">' + escapeHtml(formatCount(s.viewerCount)) + '</span>' +
                    '</div>' +
                    '<div class="card-body">' +
                        '<div class="card-title">' + escapeHtml(s.title || s.userName) + '</div>' +
                        '<div class="card-sub">' + escapeHtml(s.userName) + '</div>' +
                        (s.gameName ? '<div class="card-game">' + escapeHtml(s.gameName) + '</div>' : '') +
                    '</div>';
                inner.onclick = function () {
                    if (global.PureTvPlayer && global.PureTvPlayer.isOpen()) return;
                    liveFeedList = streams;
                    global.PureTvPlayer.openLive(s);
                };
                card.appendChild(inner);
                grid.appendChild(card);
            })(streams[i]);
        }
        container.appendChild(grid);
    }

    function renderGameCards(games, container) {
        var grid = document.createElement('div');
        grid.className = 'card-grid';
        for (var i = 0; i < games.length; i++) {
            (function (g) {
                var card = document.createElement('div');
                card.className = 'game-card';
                var inner = document.createElement('div');
                inner.className = 'stream-card-inner focusable';
                inner.setAttribute('tabindex', '0');
                inner.innerHTML =
                    '<div class="game-thumb-box">' +
                        (g.boxArtUrl ? '<img src="' + escapeHtml(g.boxArtUrl) + '" alt="">' : '') +
                    '</div>' +
                    '<div class="card-body">' +
                        '<div class="card-title">' + escapeHtml(g.name) + '</div>' +
                        (g.viewersCount ? '<div class="card-sub">' + escapeHtml(formatCount(g.viewersCount)) + ' viewers</div>' : '') +
                    '</div>';
                inner.onclick = function () {
                    navigate('category', { game: g });
                };
                card.appendChild(inner);
                grid.appendChild(card);
            })(games[i]);
        }
        container.appendChild(grid);
    }

    // ---- Screens -------------------------------------------------------------

    function renderHome() {
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Home</div>' +
                '<div class="screen-subtitle">Ad-free live streams</div>' +
            '</div>' +
            '<div id="home-body"><div class="empty-state">Loading live streams...</div></div>';

        var body = document.getElementById('home-body');

        function addSection(title, list) {
            if (!list || list.length === 0) return;
            var h = document.createElement('div');
            h.className = 'section-heading';
            h.textContent = title + ' (' + list.length + ')';
            body.appendChild(h);
            renderStreamCards(list, body);
        }

        function loadRest(followedList) {
            var pending = 2;
            var curated = [];
            var top = [];
            var topErr = null;
            function done() {
                pending--;
                if (pending > 0 || currentRoute !== 'home') return;
                body.innerHTML = '';
                var shown = {};
                var followedShown = filterHome(followedList || [], shown);
                var curatedShown = filterHome(curated, shown);
                var topShown = filterHome(top, shown);

                addSection('Followed Live', followedShown);
                addSection('Recommended Live', curatedShown);
                if (topErr && topShown.length === 0) {
                    var errDiv = document.createElement('div');
                    errDiv.className = 'empty-state';
                    errDiv.innerHTML = '<div style="margin-bottom:20px;">Could not load top streams. Retrying...</div>' +
                        '<button id="btn-home-retry" class="pill-btn active focusable">Retry Now</button>';
                    body.appendChild(errDiv);
                    document.getElementById('btn-home-retry').onclick = function () { renderHome(); };
                    if (!renderHome._autoRetried) {
                        renderHome._autoRetried = true;
                        setTimeout(function () {
                            if (currentRoute === 'home') renderHome();
                        }, 3000);
                    }
                } else {
                    renderHome._autoRetried = false;
                    addSection('Top Live on Twitch', topShown);
                }
                global.PureTvNav.focusFirst(body);
            }
            global.PureTvApi.getLiveForLogins(CURATED_LOGINS, function (err, list) {
                curated = err ? [] : list;
                done();
            });
            global.PureTvApi.getTopStreams(24, function (err, list) {
                topErr = err;
                top = err ? [] : list;
                done();
            });
        }

        if (auth && auth.token && auth.userId) {
            global.PureTvApi.getFollowedLiveStreams(auth.userId, auth.token, function (err, followed) {
                loadRest(err ? [] : followed);
            });
        } else {
            loadRest([]);
        }
    }

    function renderFollowing() {
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Following</div>' +
                '<div class="screen-subtitle">Your live followed channels</div>' +
            '</div>' +
            '<div id="following-body"></div>';

        var body = document.getElementById('following-body');
        if (!auth || !auth.token || !auth.userId) {
            body.innerHTML =
                '<div class="action-row">' +
                    '<button id="btn-go-login" class="pill-btn active focusable">Sign In for Your Own Follows</button>' +
                '</div>' +
                '<div id="default-follows"><div class="empty-state">Loading default follows...</div></div>';
            document.getElementById('btn-go-login').onclick = function () { navigate('login'); };
            global.PureTvApi.getLiveForLogins(CURATED_LOGINS, function (err, list) {
                if (currentRoute !== 'following') return;
                var box = document.getElementById('default-follows');
                var live = filterHome(err ? [] : list, null);
                box.innerHTML = '';
                if (live.length === 0) {
                    box.innerHTML = '<div class="empty-state">None of the default channels are live right now.</div>';
                } else {
                    var h = document.createElement('div');
                    h.className = 'section-heading';
                    h.textContent = 'Default Follows Live (' + live.length + ')';
                    box.appendChild(h);
                    renderStreamCards(live, box);
                }
                global.PureTvNav.focusFirst(body);
            });
            global.PureTvNav.focusFirst(body);
            return;
        }

        body.innerHTML = '<div class="empty-state">Loading followed channels...</div>';
        global.PureTvApi.getFollowedLiveStreams(auth.userId, auth.token, function (err, streams) {
            if (currentRoute !== 'following') return;
            body.innerHTML = '';
            if (err) {
                body.innerHTML = '<div class="empty-state">Could not load follows: ' + escapeHtml(err.message) + '</div>';
                return;
            }
            if (streams.length === 0) {
                body.innerHTML = '<div class="empty-state">None of your followed channels are live right now.</div>';
                return;
            }
            renderStreamCards(streams, body);
            global.PureTvNav.focusFirst(body);
        });
    }

    function renderBrowse() {
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Browse</div>' +
                '<div class="screen-subtitle">Top categories</div>' +
            '</div>' +
            '<div id="browse-body"><div class="empty-state">Loading categories...</div></div>';

        var body = document.getElementById('browse-body');
        global.PureTvApi.getTopGames(30, function (err, games) {
            if (currentRoute !== 'browse') return;
            body.innerHTML = '';
            if (err) {
                body.innerHTML = '<div class="empty-state">Could not load categories: ' + escapeHtml(err.message) + '</div>';
                return;
            }
            renderGameCards(games, body);
            global.PureTvNav.focusFirst(body);
        });
    }

    function renderCategory(params) {
        var game = params && params.game;
        if (!game) return navigate('browse');
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">' + escapeHtml(game.name) + '</div>' +
                '<div class="screen-subtitle">' + (game.viewersCount ? escapeHtml(formatCount(game.viewersCount)) + ' viewers' : '') + '</div>' +
            '</div>' +
            '<div id="cat-body"><div class="empty-state">Loading streams...</div></div>';

        var body = document.getElementById('cat-body');
        global.PureTvApi.getGameStreams(game.id, 24, function (err, streams) {
            if (currentRoute !== 'category') return;
            body.innerHTML = '';
            if (err || streams.length === 0) {
                body.innerHTML = '<div class="empty-state">No live streams found in this category.</div>';
                return;
            }
            renderStreamCards(streams, body);
            global.PureTvNav.focusFirst(body);
        });
    }

    function renderSearch() {
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Search</div>' +
                '<div class="screen-subtitle">Channels and categories</div>' +
            '</div>' +
            '<div class="search-bar-row">' +
                '<input id="search-input" class="search-input focusable" type="text" placeholder="Type a channel or game name...">' +
                '<button id="btn-do-search" class="pill-btn active focusable">Search</button>' +
            '</div>' +
            '<div id="search-results"><div class="empty-state">Enter a channel or category name and press Search.</div></div>';

        var input = document.getElementById('search-input');
        var btn = document.getElementById('btn-do-search');
        var results = document.getElementById('search-results');

        function runSearch() {
            var q = (input.value || '').trim();
            if (!q) return;
            results.innerHTML = '<div class="empty-state">Searching for "' + escapeHtml(q) + '"...</div>';
            global.PureTvApi.search(q, function (err, data) {
                if (currentRoute !== 'search') return;
                results.innerHTML = '';
                if (err && (!data || (data.channels.length === 0 && data.games.length === 0))) {
                    results.innerHTML = '<div class="empty-state">Search failed: ' + escapeHtml(err.message) + '</div>';
                    return;
                }
                if (data.channels.length > 0) {
                    var chHead = document.createElement('div');
                    chHead.className = 'section-heading';
                    chHead.textContent = 'Channels';
                    results.appendChild(chHead);

                    var grid = document.createElement('div');
                    grid.className = 'card-grid';
                    for (var i = 0; i < data.channels.length; i++) {
                        (function (c) {
                            var card = document.createElement('div');
                            card.className = 'stream-card';
                            var inner = document.createElement('div');
                            inner.className = 'stream-card-inner focusable';
                            inner.setAttribute('tabindex', '0');
                            inner.innerHTML =
                                '<div class="thumb-box">' +
                                    (c.thumbnailUrl ? '<img src="' + escapeHtml(c.thumbnailUrl) + '" alt="">' : '') +
                                    '<div class="thumb-scrim"></div>' +
                                    (c.isLive ? '<span class="card-live-badge">LIVE</span>' : '') +
                                    (c.isLive ? '<span class="card-viewers">' + escapeHtml(formatCount(c.viewerCount)) + '</span>' : '') +
                                '</div>' +
                                '<div class="card-body">' +
                                    '<div class="card-title">' + escapeHtml(c.userName) + '</div>' +
                                    '<div class="card-sub">' + escapeHtml(c.title || (c.isLive ? 'Live' : 'Offline')) + '</div>' +
                                    (c.gameName ? '<div class="card-game">' + escapeHtml(c.gameName) + '</div>' : '') +
                                '</div>';
                            inner.onclick = function () {
                                if (c.isLive) global.PureTvPlayer.openLive(c);
                                else navigate('channel', { login: c.userLogin });
                            };
                            card.appendChild(inner);
                            grid.appendChild(card);
                        })(data.channels[i]);
                    }
                    results.appendChild(grid);
                }

                if (data.games.length > 0) {
                    var gHead = document.createElement('div');
                    gHead.className = 'section-heading';
                    gHead.textContent = 'Categories';
                    results.appendChild(gHead);
                    renderGameCards(data.games, results);
                }

                if (data.channels.length === 0 && data.games.length === 0) {
                    results.innerHTML = '<div class="empty-state">No results for "' + escapeHtml(q) + '".</div>';
                }
            });
        }

        btn.onclick = runSearch;
        input.onkeydown = function (e) {
            if ((e.keyCode || e.which) === 13) {
                e.preventDefault();
                runSearch();
            }
        };
        global.PureTvNav.focus(input);
    }

    function renderChannel(params) {
        var login = params && params.login;
        if (!login) return navigate('home');
        var root = screenEl();
        root.innerHTML = '<div class="empty-state">Loading channel ' + escapeHtml(login) + '...</div>';

        global.PureTvApi.getChannel(login, function (err, ch) {
            if (currentRoute !== 'channel') return;
            if (err) {
                root.innerHTML = '<div class="empty-state">Could not load channel: ' + escapeHtml(err.message) + '</div>';
                return;
            }
            root.innerHTML =
                '<div class="channel-banner">' +
                    (ch.avatar ? '<img class="channel-avatar" src="' + escapeHtml(ch.avatar) + '" alt="">' : '') +
                    '<div>' +
                        '<div class="screen-title">' + escapeHtml(ch.displayName) + '</div>' +
                        '<div class="screen-subtitle">' + escapeHtml(formatCount(ch.followers)) + ' followers</div>' +
                        (ch.description ? '<div style="margin-top:10px;color:var(--on-surface-variant);max-width:1100px;">' + escapeHtml(ch.description) + '</div>' : '') +
                        '<div class="action-row" style="margin-top:18px;margin-bottom:0;" id="ch-actions"></div>' +
                    '</div>' +
                '</div>' +
                '<div class="section-heading">Past Broadcasts</div>' +
                '<div id="ch-vods"><div class="empty-state">Loading past broadcasts...</div></div>';

            var actions = document.getElementById('ch-actions');
            if (ch.liveStream) {
                var watchBtn = document.createElement('button');
                watchBtn.className = 'pill-btn active focusable';
                watchBtn.textContent = 'Watch Live (' + formatCount(ch.liveStream.viewerCount) + ')';
                watchBtn.onclick = function () { global.PureTvPlayer.openLive(ch.liveStream); };
                actions.appendChild(watchBtn);
            }

            var vodsBox = document.getElementById('ch-vods');
            global.PureTvApi.getChannelVideos(ch.id, 16, function (vErr, vods) {
                if (currentRoute !== 'channel') return;
                vodsBox.innerHTML = '';
                if (vErr || vods.length === 0) {
                    vodsBox.innerHTML = '<div class="empty-state">No past broadcasts available.</div>';
                    return;
                }
                var grid = document.createElement('div');
                grid.className = 'card-grid';
                for (var i = 0; i < vods.length; i++) {
                    (function (v) {
                        var card = document.createElement('div');
                        card.className = 'stream-card';
                        var inner = document.createElement('div');
                        inner.className = 'stream-card-inner focusable';
                        inner.setAttribute('tabindex', '0');
                        inner.innerHTML =
                            '<div class="thumb-box">' +
                                (v.thumbnailUrl ? '<img src="' + escapeHtml(v.thumbnailUrl) + '" alt="">' : '') +
                                '<div class="thumb-scrim"></div>' +
                                '<span class="card-viewers">' + escapeHtml(formatCount(v.viewCount)) + ' views</span>' +
                                '<span class="card-duration">' + escapeHtml(formatDuration(v.lengthSeconds)) + '</span>' +
                            '</div>' +
                            '<div class="card-body">' +
                                '<div class="card-title">' + escapeHtml(v.title) + '</div>' +
                                '<div class="card-sub">' + escapeHtml(ch.displayName) + '</div>' +
                            '</div>';
                        inner.onclick = function () { global.PureTvPlayer.openVod(v); };
                        card.appendChild(inner);
                        grid.appendChild(card);
                    })(vods[i]);
                }
                vodsBox.appendChild(grid);
                global.PureTvNav.focusFirst(root);
            });
            global.PureTvNav.focusFirst(root);
        });
    }

    function renderSettings() {
        var root = screenEl();
        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Settings</div>' +
                '<div class="screen-subtitle">PureTV for LG webOS v1.18.0</div>' +
            '</div>';

        // Theme group
        var themeGrp = document.createElement('div');
        themeGrp.className = 'settings-group';
        themeGrp.innerHTML = '<div class="settings-group-title">Appearance & Theme</div><div class="action-row" id="theme-row"></div>';
        root.appendChild(themeGrp);

        var themeRow = document.getElementById('theme-row');
        for (var i = 0; i < THEMES.length; i++) {
            (function (t) {
                var btn = document.createElement('button');
                btn.className = 'pill-btn focusable' + (settings.theme === t.key ? ' active' : '');
                btn.textContent = t.name;
                btn.onclick = function () {
                    settings.theme = t.key;
                    saveSettings();
                    applyTheme(t.key);
                    renderSettings();
                    toast('Theme: ' + t.name);
                };
                themeRow.appendChild(btn);
            })(THEMES[i]);
        }

        // Playback & Ad-Block group
        var playGrp = document.createElement('div');
        playGrp.className = 'settings-group';
        playGrp.innerHTML = '<div class="settings-group-title">Playback & Ad Blocking</div>';

        function addToggleRow(parent, title, desc, settingKey) {
            var row = document.createElement('div');
            row.className = 'setting-row';
            row.innerHTML = '<div><div class="setting-label">' + escapeHtml(title) + '</div>' +
                '<div class="setting-desc">' + escapeHtml(desc) + '</div></div>';
            var btn = document.createElement('button');
            btn.className = 'pill-btn focusable' + (settings[settingKey] ? ' active' : '');
            btn.textContent = settings[settingKey] ? 'ON' : 'OFF';
            btn.onclick = function () {
                settings[settingKey] = !settings[settingKey];
                saveSettings();
                renderSettings();
            };
            row.appendChild(btn);
            parent.appendChild(row);
        }

        addToggleRow(playGrp, 'Ad Blocker (VAFT Engine)', 'Pre-probes prerolls, swaps ad playlists to clean feeds, and strips ad pods locally on your TV.', 'adBlock');
        addToggleRow(playGrp, 'Low Latency Mode', 'Tightens playlist refresh and promotes prefetch segments closer to live.', 'lowLatency');
        addToggleRow(playGrp, 'Show Stream Delay', 'Displays live delay in seconds beside the LIVE pill.', 'showDelay');

        // Aggressive Reconnect Mode row
        var rRow = document.createElement('div');
        rRow.className = 'setting-row';
        var isBufMode = settings.reconnectMode === 'buffer';
        rRow.innerHTML = '<div><div class="setting-label">Aggressive Reconnect Mode</div>' +
            '<div class="setting-desc">' +
            (isBufMode
                ? 'Resume Position: furiously reconnects and resumes right from where the stream cut out (up to 90s buffer).'
                : 'Real-Time Live: furiously reconnects and snaps to the live edge so the stream never hangs or drifts.') +
            '</div></div>';
        var rBtn = document.createElement('button');
        rBtn.className = 'pill-btn active focusable';
        rBtn.textContent = isBufMode ? 'Resume Position' : 'Real-Time Live';
        rBtn.onclick = function () {
            settings.reconnectMode = isBufMode ? 'realtime' : 'buffer';
            saveSettings();
            renderSettings();
            toast('Reconnect: ' + (settings.reconnectMode === 'buffer' ? 'Resume Position' : 'Real-Time Live'));
        };
        rRow.appendChild(rBtn);
        playGrp.appendChild(rRow);

        // Default quality row
        var qRow = document.createElement('div');
        qRow.className = 'setting-row';
        qRow.innerHTML = '<div><div class="setting-label">Default Stream Quality</div>' +
            '<div class="setting-desc">Auto adapts to Wi-Fi speed; Source locks highest quality.</div></div>';
        var qBtn = document.createElement('button');
        qBtn.className = 'pill-btn active focusable';
        qBtn.textContent = settings.defaultQuality === 'source' ? 'Source' : 'Auto';
        qBtn.onclick = function () {
            settings.defaultQuality = settings.defaultQuality === 'source' ? 'auto' : 'source';
            saveSettings();
            renderSettings();
        };
        qRow.appendChild(qBtn);
        playGrp.appendChild(qRow);

        // Chat size row
        var cRow = document.createElement('div');
        cRow.className = 'setting-row';
        cRow.innerHTML = '<div><div class="setting-label">Chat Text Size</div>' +
            '<div class="setting-desc">Adjust chat readability from the couch.</div></div>';
        var cBtn = document.createElement('button');
        cBtn.className = 'pill-btn active focusable';
        var sizeNames = { sm: 'Small', md: 'Medium', lg: 'Large', xl: 'Extra Large' };
        cBtn.textContent = sizeNames[settings.chatSize] || 'Medium';
        cBtn.onclick = function () {
            var order = ['sm', 'md', 'lg', 'xl'];
            var next = order[(order.indexOf(settings.chatSize) + 1) % order.length];
            settings.chatSize = next;
            saveSettings();
            global.PureTvChat.setSize(next);
            renderSettings();
        };
        cRow.appendChild(cBtn);
        playGrp.appendChild(cRow);

        root.appendChild(playGrp);
        global.PureTvNav.focusFirst(root);
    }

    function stopLoginPoll() {
        if (loginPollTimer) { clearInterval(loginPollTimer); loginPollTimer = null; }
    }

    function renderLogin() {
        stopLoginPoll();
        var root = screenEl();

        if (auth && auth.token) {
            root.innerHTML =
                '<div class="screen-header">' +
                    '<div class="screen-title">Account</div>' +
                    '<div class="screen-subtitle">Signed in to Twitch</div>' +
                '</div>' +
                '<div class="settings-group">' +
                    '<div class="setting-row">' +
                        '<div><div class="setting-label">' + escapeHtml(auth.displayName || auth.login) + '</div>' +
                        '<div class="setting-desc">Your session stays locally on this TV.</div></div>' +
                        '<button id="btn-sign-out" class="pill-btn focusable">Sign Out</button>' +
                    '</div>' +
                '</div>';
            document.getElementById('btn-sign-out').onclick = function () {
                auth = null;
                saveAuth();
                toast('Signed out');
                renderLogin();
            };
            global.PureTvNav.focusFirst(root);
            return;
        }

        root.innerHTML =
            '<div class="screen-header">' +
                '<div class="screen-title">Sign In to Twitch</div>' +
                '<div class="screen-subtitle">No password typed on TV</div>' +
            '</div>' +
            '<div class="login-card">' +
                '<div class="qr-wrap"><canvas id="login-qr"></canvas></div>' +
                '<div>' +
                    '<div style="font-size:24px;color:var(--on-surface-variant);">1. Scan the QR code or open on your phone:</div>' +
                    '<div style="font-size:30px;font-weight:700;margin-top:6px;">twitch.tv/activate</div>' +
                    '<div style="font-size:24px;color:var(--on-surface-variant);margin-top:24px;">2. Enter this activation code:</div>' +
                    '<div class="login-code" id="login-user-code">........</div>' +
                    '<div id="login-status" style="font-size:20px;color:var(--on-surface-variant);">Requesting code from Twitch...</div>' +
                    '<div style="margin-top:22px;"><button id="btn-retry-code" class="pill-btn focusable">New Code</button></div>' +
                '</div>' +
            '</div>';

        global.PureTvQr.renderToCanvas(document.getElementById('login-qr'), 'https://www.twitch.tv/activate', 240);
        document.getElementById('btn-retry-code').onclick = renderLogin;
        global.PureTvNav.focusFirst(root);

        global.PureTvApi.requestDeviceCode(function (err, res) {
            if (currentRoute !== 'login') return;
            var codeEl = document.getElementById('login-user-code');
            var stEl = document.getElementById('login-status');
            if (err || !res || !res.user_code) {
                if (stEl) stEl.textContent = 'Could not request code: ' + (err ? err.message : 'Unknown error');
                return;
            }
            if (codeEl) codeEl.textContent = res.user_code;
            if (stEl) stEl.textContent = 'Waiting for you to authorize on your phone...';

            var intervalMs = Math.max(5, res.interval || 5) * 1000;
            loginPollTimer = setInterval(function () {
                if (currentRoute !== 'login') { stopLoginPoll(); return; }
                global.PureTvApi.pollDeviceToken(res.device_code, function (pErr, pRes) {
                    if (pErr || !pRes) return;
                    if (pRes.access_token) {
                        stopLoginPoll();
                        if (stEl) stEl.textContent = 'Signed in! Loading your profile...';
                        global.PureTvApi.getCurrentUser(pRes.access_token, function (uErr, user) {
                            auth = {
                                token: pRes.access_token,
                                refreshToken: pRes.refresh_token || '',
                                userId: user ? user.id : '',
                                login: user ? user.login : '',
                                displayName: user ? user.displayName : 'Twitch User'
                            };
                            saveAuth();
                            toast('Welcome, ' + auth.displayName + '!');
                            navigate('following');
                        });
                    }
                });
            }, intervalMs);
        });
    }

    // ---- Router --------------------------------------------------------------

    function navigate(route, params, pushHistory) {
        stopLoginPoll();
        if (pushHistory !== false && currentRoute && currentRoute !== route) {
            routeHistory.push({ route: currentRoute });
            if (routeHistory.length > 10) routeHistory.shift();
        }
        currentRoute = route;
        setActiveNav(route);
        document.getElementById('main-content').scrollTop = 0;

        if (route === 'home') { lastFeedLoadedAt = Date.now(); renderHome(); }
        else if (route === 'following') { lastFeedLoadedAt = Date.now(); renderFollowing(); }
        else if (route === 'browse') renderBrowse();
        else if (route === 'category') renderCategory(params);
        else if (route === 'search') renderSearch();
        else if (route === 'channel') renderChannel(params);
        else if (route === 'settings') renderSettings();
        else if (route === 'login') renderLogin();
    }

    function handleBack() {
        if (global.PureTvPlayer.isOpen()) {
            global.PureTvPlayer.close();
            return;
        }
        if (routeHistory.length > 0) {
            var prev = routeHistory.pop();
            navigate(prev.route, prev.params, false);
        } else if (currentRoute !== 'home') {
            navigate('home', null, false);
        } else {
            global.PureTvBridge.exitApp();
        }
    }

    function flipChannel(delta) {
        if (!liveFeedList || liveFeedList.length < 2) return;
        var cur = global.PureTvPlayer.getCurrentChannel();
        var idx = -1;
        for (var i = 0; i < liveFeedList.length; i++) {
            if (liveFeedList[i].userLogin === cur) { idx = i; break; }
        }
        var nextIdx = (idx + delta + liveFeedList.length) % liveFeedList.length;
        var nextStream = liveFeedList[nextIdx];
        toast('Switching to ' + nextStream.userName);
        global.PureTvPlayer.openLive(nextStream);
    }

    // ---- Bootstrap -----------------------------------------------------------

    function init() {
        applyTheme(settings.theme);
        updateAccountNav();

        var navItems = document.querySelectorAll('#nav-rail .nav-item');
        for (var i = 0; i < navItems.length; i++) {
            (function (btn) {
                btn.onclick = function () {
                    navigate(btn.getAttribute('data-nav'));
                };
            })(navItems[i]);
        }

        var st = document.getElementById('service-status');
        global.PureTvBridge.init(function (err, url) {
            if (st) st.textContent = err ? 'Proxy offline (check service)' : 'Engine ready';
            navigate('home', null, false);
        });

        // Refresh stale Home/Following lists when the TV wakes or every 2 minutes
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && !global.PureTvPlayer.isOpen()) {
                refreshFeedIfStale(45000);
            }
        });
        setInterval(function () {
            if (!document.hidden && !global.PureTvPlayer.isOpen()) {
                refreshFeedIfStale(120000);
            }
        }, 60000);
    }

    function refreshFeedIfStale(maxAgeMs) {
        if (currentRoute !== 'home' && currentRoute !== 'following') return;
        if (Date.now() - lastFeedLoadedAt < maxAgeMs) return;
        navigate(currentRoute, null, false);
    }

    function onPlayerClosed() {
        if ((currentRoute === 'home' || currentRoute === 'following') && (Date.now() - lastFeedLoadedAt > 45000)) {
            navigate(currentRoute, null, false);
        } else {
            global.PureTvNav.focusFirst(document.getElementById('screen-container'));
        }
    }

    global.PureTvApp = {
        navigate: navigate,
        openChannel: function (login) { navigate('channel', { login: login }); },
        handleBack: handleBack,
        onPlayerClosed: onPlayerClosed,
        flipChannel: flipChannel,
        toast: toast,
        getSetting: function (k) { return settings[k]; },
        setSetting: function (k, v) { settings[k] = v; saveSettings(); },
        getAuth: function () { return auth; }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})(window);
