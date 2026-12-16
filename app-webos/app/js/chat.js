/* PureTV Twitch IRC WebSocket Chat Client (ES5 compatible, 7TV/BTTV/FFZ + Twitch emotes) */
(function (global) {
    'use strict';

    var IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
    // Keep live chat DOM well under webOS Chromium's 4096px GPU texture limit
    // (75 messages at Large/XL font hit 6287px+, causing webOS to blank the layer!)
    var MAX_MESSAGES = 28;
    var DEFAULT_COLORS = [
        '#FF6B6B', '#4ECDC4', '#FFE66D', '#A78BFA', '#60A5FA',
        '#34D399', '#F472B6', '#FB923C', '#2DD4BF', '#C084FC'
    ];

    var ws = null;
    var activeChannel = null;
    var thirdPartyEmotes = {};
    var reconnectTimer = null;
    var pingTimer = null;
    var intentionalClose = false;
    var lastActivityAt = 0;
    var forceAnon = false;

    function container() { return document.getElementById('chat-messages'); }
    function dot() { return document.getElementById('chat-conn-dot'); }

    function setConnected(ok) {
        var d = dot();
        if (!d) return;
        if (ok) d.classList.add('connected');
        else d.classList.remove('connected');
    }

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function pickColor(name) {
        var h = 0;
        for (var i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
        return DEFAULT_COLORS[Math.abs(h) % DEFAULT_COLORS.length];
    }

    function parseTags(tagStr) {
        var tags = {};
        if (!tagStr) return tags;
        var parts = tagStr.split(';');
        for (var i = 0; i < parts.length; i++) {
            var eq = parts[i].indexOf('=');
            if (eq > 0) {
                tags[parts[i].substring(0, eq)] = parts[i].substring(eq + 1);
            }
        }
        return tags;
    }

    function buildMessageHtml(text, twitchEmotesTag) {
        // Parse native Twitch emote ranges: id:start-end,start-end/id2:start-end
        var ranges = [];
        if (twitchEmotesTag) {
            var groups = twitchEmotesTag.split('/');
            for (var g = 0; g < groups.length; g++) {
                var colon = groups[g].indexOf(':');
                if (colon <= 0) continue;
                var id = groups[g].substring(0, colon);
                var spans = groups[g].substring(colon + 1).split(',');
                for (var s = 0; s < spans.length; s++) {
                    var dash = spans[s].indexOf('-');
                    if (dash <= 0) continue;
                    var st = parseInt(spans[s].substring(0, dash), 10);
                    var en = parseInt(spans[s].substring(dash + 1), 10);
                    if (!isNaN(st) && !isNaN(en)) {
                        ranges.push({ start: st, end: en, id: id });
                    }
                }
            }
            ranges.sort(function (a, b) { return a.start - b.start; });
        }

        function renderTextWithThirdParty(segment) {
            var words = segment.split(' ');
            var out = [];
            for (var w = 0; w < words.length; w++) {
                var word = words[w];
                var url = thirdPartyEmotes[word];
                if (url) {
                    out.push('<img class="chat-emote" src="' + escapeHtml(url) + '" alt="' + escapeHtml(word) +
                        '" data-name="' + escapeHtml(word) + '">');
                } else {
                    out.push(escapeHtml(word));
                }
            }
            return out.join(' ');
        }

        if (ranges.length === 0) return renderTextWithThirdParty(text);

        var html = '';
        var cursor = 0;
        for (var r = 0; r < ranges.length; r++) {
            var rng = ranges[r];
            if (rng.start > cursor) {
                html += renderTextWithThirdParty(text.substring(cursor, rng.start));
            }
            var emoteUrl = 'https://static-cdn.jtvnw.net/emoticons/v2/' + encodeURIComponent(rng.id) + '/default/dark/2.0';
            var emoteName = text.substring(rng.start, rng.end + 1);
            html += '<img class="chat-emote" src="' + emoteUrl + '" alt="' + escapeHtml(emoteName) +
                '" data-name="' + escapeHtml(emoteName) + '">';
            cursor = rng.end + 1;
        }
        if (cursor < text.length) {
            html += renderTextWithThirdParty(text.substring(cursor));
        }
        return html;
    }

    function appendMessage(user, color, text, emotesTag) {
        var box = container();
        if (!box) return;
        var el = document.createElement('div');
        el.className = 'chat-msg';
        el.innerHTML = '<span class="chat-user" style="color:' + escapeHtml(color) + '">' +
            escapeHtml(user) + ':</span>' + buildMessageHtml(text, emotesTag);
        box.appendChild(el);
        if (paused) {
            // Frozen: keep everything so the viewer can scroll back, up to a hard cap.
            pendingCount++;
            updatePausedBadge();
            while (box.childNodes.length > MAX_PAUSED_MESSAGES) {
                if (box.firstChild === selectedEl) selectedEl = null;
                box.removeChild(box.firstChild);
            }
            return;
        }
        if (hoverHold) {
            // Pointer is over chat: don't scroll or trim the top, so the line under
            // the cursor stays put. Released when the pointer leaves or hides.
            while (box.childNodes.length > MAX_PAUSED_MESSAGES) box.removeChild(box.firstChild);
            return;
        }
        while (box.childNodes.length > MAX_MESSAGES || (box.childNodes.length > 10 && box.scrollHeight > 2800)) {
            box.removeChild(box.firstChild);
        }
        box.scrollTop = box.scrollHeight;
    }

    // ---- Magic Remote pointer: hover hold + emote name tooltip ---------------

    var hoverHold = false;
    var tooltipTarget = null;

    function tooltipEl() { return document.getElementById('emote-tooltip'); }

    function emoteSource(url) {
        if (url.indexOf('7tv') !== -1) return '7TV';
        if (url.indexOf('betterttv') !== -1) return 'BTTV';
        if (url.indexOf('frankerfacez') !== -1) return 'FFZ';
        return 'Twitch';
    }

    function largeEmoteUrl(url) {
        return url
            .replace(/\/default\/dark\/2\.0$/, '/default/dark/3.0')
            .replace(/\/2x\.webp$/, '/4x.webp')
            .replace(/\/emote\/([^/]+)\/2x$/, '/emote/$1/3x');
    }

    function showTooltip(img) {
        var tip = tooltipEl();
        if (!tip) return;
        var name = img.getAttribute('data-name') || img.getAttribute('alt') || '';
        if (!name) return;
        var src = img.getAttribute('src') || '';
        tooltipTarget = img;
        tip.innerHTML =
            '<img class="emote-tooltip-img" src="' + escapeHtml(largeEmoteUrl(src)) + '" alt="">' +
            '<div class="emote-tooltip-name">' + escapeHtml(name) + '</div>' +
            '<div class="emote-tooltip-source">' + emoteSource(src) + ' emote</div>';
        tip.classList.remove('hidden');
        positionTooltip();
        var bigImg = tip.querySelector('.emote-tooltip-img');
        if (bigImg) {
            // The bigger image changes the tooltip size once loaded; fall back to
            // the chat-size image if the larger variant does not exist.
            bigImg.onload = positionTooltip;
            bigImg.onerror = function () {
                bigImg.onerror = null;
                bigImg.src = src;
            };
        }
    }

    function positionTooltip() {
        var tip = tooltipEl();
        if (!tip || !tooltipTarget) return;
        if (!document.body.contains(tooltipTarget)) { hideTooltip(); return; }
        var r = tooltipTarget.getBoundingClientRect();
        // Chat sits on the right edge of the screen, so open the tooltip to the left.
        var tipW = tip.offsetWidth;
        var tipH = tip.offsetHeight;
        var left = r.left - tipW - 18;
        if (left < 12) left = r.right + 18;
        var top = r.top + r.height / 2 - tipH / 2;
        if (top < 12) top = 12;
        if (top + tipH > 1068) top = 1068 - tipH;
        tip.style.left = Math.round(left) + 'px';
        tip.style.top = Math.round(top) + 'px';
    }

    function hideTooltip() {
        tooltipTarget = null;
        var tip = tooltipEl();
        if (tip) tip.classList.add('hidden');
    }

    function releaseHoverHold() {
        hideTooltip();
        if (!hoverHold) return;
        hoverHold = false;
        var box = container();
        if (box && !paused) {
            while (box.childNodes.length > MAX_MESSAGES) box.removeChild(box.firstChild);
            box.scrollTop = box.scrollHeight;
        }
    }

    function bindPointerEvents() {
        var box = container();
        if (!box) return;
        box.addEventListener('mouseover', function (e) {
            hoverHold = true;
            var t = e.target;
            if (t && t.classList && t.classList.contains('chat-emote')) {
                showTooltip(t);
            }
        });
        box.addEventListener('mouseout', function (e) {
            var t = e.target;
            if (t === tooltipTarget) hideTooltip();
            // Left the chat box entirely (not just moved between children)
            var to = e.relatedTarget;
            if (!to || !box.contains(to)) releaseHoverHold();
        });
        // webOS hides the Magic Remote pointer after inactivity or when the
        // D-pad is used, without firing mouseout.
        document.addEventListener('cursorStateChange', function (e) {
            var visible = e && e.detail && e.detail.visibility;
            if (!visible) releaseHoverHold();
        });
        document.addEventListener('keydown', function () {
            if (hoverHold) releaseHoverHold();
        }, true);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindPointerEvents);
    } else {
        bindPointerEvents();
    }

    // ---- Chat focus mode (paused, scrollable) ---------------------------------

    var MAX_PAUSED_MESSAGES = 120;
    var paused = false;
    var pendingCount = 0;
    var selectedEl = null;

    function panel() { return document.getElementById('chat-panel'); }

    function updatePausedBadge() {
        var badge = document.getElementById('chat-paused-badge');
        if (!badge) return;
        if (!paused) {
            badge.classList.add('hidden');
            return;
        }
        badge.textContent = pendingCount > 0 ? ('Paused \u00b7 ' + pendingCount + ' new') : 'Paused';
        badge.classList.remove('hidden');
    }

    function selectEl(el) {
        if (selectedEl) selectedEl.classList.remove('selected');
        selectedEl = el;
        if (!el) return;
        el.classList.add('selected');
        var box = container();
        var top = el.offsetTop - box.offsetTop;
        var bottom = top + el.offsetHeight;
        var pad = 24;
        if (top < box.scrollTop + pad) {
            box.scrollTop = Math.max(0, top - pad);
        } else if (bottom > box.scrollTop + box.clientHeight - pad) {
            box.scrollTop = bottom - box.clientHeight + pad;
        }
    }

    function pauseChat() {
        var box = container();
        if (!box) return;
        paused = true;
        pendingCount = 0;
        var p = panel();
        if (p) p.classList.add('chat-focused');
        selectEl(box.lastChild || null);
        updatePausedBadge();
    }

    function resumeChat() {
        var box = container();
        paused = false;
        pendingCount = 0;
        if (selectedEl) selectedEl.classList.remove('selected');
        selectedEl = null;
        var p = panel();
        if (p) p.classList.remove('chat-focused');
        if (box) {
            while (box.childNodes.length > MAX_MESSAGES) box.removeChild(box.firstChild);
            box.scrollTop = box.scrollHeight;
        }
        updatePausedBadge();
    }

    function moveSelection(delta) {
        var box = container();
        if (!box || !paused) return;
        var target = selectedEl;
        if (!target || target.parentNode !== box) target = box.lastChild;
        var steps = Math.abs(delta);
        for (var i = 0; i < steps && target; i++) {
            var next = delta < 0 ? target.previousSibling : target.nextSibling;
            if (!next) break;
            target = next;
        }
        selectEl(target);
    }

    function handleLine(line) {
        if (!line) return;
        if (line.indexOf('PING') === 0) {
            if (ws && ws.readyState === 1) ws.send('PONG :tmi.twitch.tv');
            return;
        }
        // If user OAuth token expired, fall back to anonymous read-only chat immediately
        if (line.indexOf('NOTICE * :Login authentication failed') !== -1 ||
            line.indexOf('NOTICE * :Improperly formatted auth') !== -1) {
            forceAnon = true;
            if (ws) { try { ws.close(); } catch (e) {} }
            return;
        }
        var tags = {};
        var rest = line;
        if (rest.charAt(0) === '@') {
            var sp = rest.indexOf(' ');
            if (sp > 0) {
                tags = parseTags(rest.substring(1, sp));
                rest = rest.substring(sp + 1);
            }
        }
        var privIdx = rest.indexOf(' PRIVMSG #');
        if (privIdx === -1) return;

        var msgIdx = rest.indexOf(' :', privIdx);
        if (msgIdx === -1) return;
        var text = rest.substring(msgIdx + 2);
        var displayName = tags['display-name'] || rest.substring(1, rest.indexOf('!')) || 'viewer';
        var color = tags.color || pickColor(displayName);
        appendMessage(displayName, color, text, tags.emotes || '');
    }

    function openSocket(channel, auth) {
        if (ws) {
            try { ws.close(); } catch (e) {}
            ws = null;
        }
        intentionalClose = false;
        try {
            ws = new WebSocket(IRC_URL);
        } catch (e) {
            setConnected(false);
            return;
        }

        ws.onopen = function () {
            lastActivityAt = Date.now();
            setConnected(true);
            ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
            if (!forceAnon && auth && auth.token && auth.login) {
                ws.send('PASS oauth:' + auth.token);
                ws.send('NICK ' + auth.login.toLowerCase());
            } else {
                ws.send('NICK justinfan' + Math.floor(10000 + Math.random() * 89999));
            }
            ws.send('JOIN #' + channel.toLowerCase());

            if (pingTimer) clearInterval(pingTimer);
            pingTimer = setInterval(function () {
                if (!ws || ws.readyState !== 1) return;
                // Detect half-open WebSockets (no PONG or chat traffic for > 50s) and force reconnect
                if (Date.now() - lastActivityAt > 50000) {
                    try { ws.close(); } catch (e) {}
                    return;
                }
                ws.send('PING :tmi.twitch.tv');
            }, 30000);
        };

        ws.onmessage = function (ev) {
            lastActivityAt = Date.now();
            var raw = String(ev.data || '');
            var lines = raw.replace(/\r\n/g, '\n').split('\n');
            for (var i = 0; i < lines.length; i++) {
                handleLine(lines[i]);
            }
        };

        ws.onclose = function () {
            setConnected(false);
            if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
            if (!intentionalClose && activeChannel === channel) {
                reconnectTimer = setTimeout(function () {
                    if (!intentionalClose && activeChannel === channel) openSocket(channel, auth);
                }, 4000);
            }
        };

        ws.onerror = function () {
            setConnected(false);
        };
    }

    global.PureTvChat = {
        connect: function (channelLogin, channelId, auth) {
            this.disconnect();
            activeChannel = channelLogin.toLowerCase();
            thirdPartyEmotes = {};
            var box = container();
            if (box) box.innerHTML = '';

            global.PureTvApi.getEmotes(channelId || '', activeChannel, function (err, map) {
                if (activeChannel === channelLogin.toLowerCase() && map) {
                    thirdPartyEmotes = map;
                }
            });

            openSocket(activeChannel, auth || null);
        },

        disconnect: function () {
            releaseHoverHold();
            if (paused) resumeChat();
            intentionalClose = true;
            activeChannel = null;
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
            if (ws) {
                try { ws.close(); } catch (e) {}
                ws = null;
            }
            setConnected(false);
        },

        setSize: function (size) {
            var box = container();
            if (!box) return;
            box.classList.remove('chat-size-sm', 'chat-size-md', 'chat-size-lg', 'chat-size-xl');
            var s = (size === 'sm' || size === 'md' || size === 'lg' || size === 'xl') ? size : 'md';
            box.classList.add('chat-size-' + s);
            if (!paused && !hoverHold) box.scrollTop = box.scrollHeight;
        },

        pause: pauseChat,
        resume: resumeChat,
        isPaused: function () { return paused; },
        moveSelection: moveSelection
    };
})(window);
