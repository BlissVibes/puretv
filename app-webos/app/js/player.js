/* PureTV Fullscreen Video Player for LG webOS (ES5 compatible)
 * Uses LG webOS hardware-accelerated <video> HLS pipeline via local ad-block proxy.
 */
(function (global) {
    'use strict';

    var RECONNECT_PLAYER_TYPES = ['embed', 'popout'];
    var MAX_AUTO_RETRIES = 2;

    var MEDIA_ERR_NAMES = {
        1: 'E_MEDIA_1_ABORTED',
        2: 'E_MEDIA_2_NETWORK',
        3: 'E_MEDIA_3_DECODE',
        4: 'E_MEDIA_4_UNSUPPORTED'
    };

    var state = {
        open: false,
        isVod: false,
        channel: null,
        streamInfo: null,
        sid: null,
        masterUrl: null,
        variants: [],
        selectedQuality: 'auto', // 'auto' or variant index
        chatOpen: false,
        barsVisible: true,
        qualityModalOpen: false,
        chatSizeModalOpen: false,
        barsTimer: null,
        statusTimer: null,
        watchdogTimer: null,
        lastRightAt: 0,
        wasPausedLive: false,
        userPaused: false,
        offlineError: false,
        isHoldingAd: false,
        holdingAdSince: 0,
        hasEverPlayed: false,
        isWaiting: false,
        waitingSince: 0,
        lastStrategy: 'INIT',
        lastVideoTime: -1,
        lastDecodedFrames: -1,
        lastBufferedEnd: -1,
        lastProgressAt: 0,
        lastPlayingWallMs: 0,
        lastRecoveryAt: 0,
        reconnectAttempts: 0,
        reconnecting: false,
        fatalError: false,
        hls: null,
        hlsMediaRecoveries: 0,
        hlsNetRecoveries: 0
    };

    function el(id) { return document.getElementById(id); }

    function formatViewers(n) {
        if (!n) return '';
        if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K viewers';
        return n + ' viewers';
    }

    function showStatus(text) {
        var box = el('player-center-status');
        var lbl = el('player-status-text');
        if (lbl) lbl.textContent = text || 'Loading...';
        if (box) box.classList.remove('hidden');
    }

    function hideStatus() {
        var box = el('player-center-status');
        if (box) box.classList.add('hidden');
    }

    function showBars(autoHide) {
        var overlay = el('player-overlay');
        if (!overlay) return;
        state.barsVisible = true;
        overlay.classList.remove('bars-hidden');
        if (state.barsTimer) clearTimeout(state.barsTimer);
        if (autoHide !== false && !state.qualityModalOpen && !state.chatSizeModalOpen) {
            state.barsTimer = setTimeout(function () {
                if (state.open && !state.qualityModalOpen && !state.chatSizeModalOpen) hideBars();
            }, 5000);
        }
    }

    function hideBars() {
        var overlay = el('player-overlay');
        if (!overlay) return;
        state.barsVisible = false;
        overlay.classList.add('bars-hidden');
        if (state.barsTimer) { clearTimeout(state.barsTimer); state.barsTimer = null; }
    }

    function updateAdBlockPill(status) {
        var pill = el('player-adblock-pill');
        if (!pill) return;
        pill.className = 'adblock-pill';
        if (status === 'AD_BLOCKED') {
            pill.classList.add('status-ok');
            pill.textContent = 'AD BLOCKED';
        } else if (status === 'AD_FILTERED') {
            pill.classList.add('status-warn');
            pill.textContent = 'AD FILTERED';
        } else if (status === 'AD_BLOCK_OFF') {
            pill.classList.add('status-err');
            pill.textContent = 'AD BLOCK OFF';
        } else if (status === 'DISABLED') {
            pill.classList.add('status-unknown');
            pill.textContent = 'AD BLOCK OFF';
        } else {
            pill.classList.add('status-unknown');
            pill.textContent = 'CHECKING';
        }
    }

    function updateDelayBadge(delaySec) {
        var badge = el('player-delay-badge');
        if (!badge) return;
        var showDelay = global.PureTvApp.getSetting('showDelay');
        if (!state.isVod && showDelay && typeof delaySec === 'number') {
            badge.textContent = delaySec.toFixed(1) + 's';
            badge.classList.remove('hidden');
        } else {
            badge.classList.add('hidden');
        }
    }

    function getReconnectMode() {
        return global.PureTvApp.getSetting('reconnectMode') === 'buffer' ? 'buffer' : 'realtime';
    }

    function updateReconnectButton() {
        var btn = el('btn-reconnect-mode');
        if (!btn) return;
        var isBuf = getReconnectMode() === 'buffer';
        btn.textContent = isBuf ? 'Resume Pos' : 'Live Sync';
        btn.classList.add('active');
    }

    function toggleReconnectMode() {
        var next = getReconnectMode() === 'buffer' ? 'realtime' : 'buffer';
        global.PureTvApp.setSetting('reconnectMode', next);
        updateReconnectButton();
        global.PureTvApp.toast(next === 'buffer'
            ? 'Reconnect: Aggressive Resume (Keep Position)'
            : 'Reconnect: Aggressive Live (Real-Time)');
        showBars(true);
    }

    function stopWatchdog() {
        if (state.watchdogTimer) { clearInterval(state.watchdogTimer); state.watchdogTimer = null; }
    }

    function resetWatchdogProgress() {
        var now = Date.now();
        state.lastProgressAt = now;
        state.lastRecoveryAt = now;
        state.reconnectAttempts = 0;
        state.reconnecting = false;
    }

    function getActiveUrl(withResumeFrom) {
        var url = state.selectedQuality === 'auto'
            ? state.masterUrl
            : (state.variants[state.selectedQuality] && state.variants[state.selectedQuality].url);
        if (!url) return null;
        if (withResumeFrom && state.lastPlayingWallMs > 0) {
            // In Resume mode, target a concrete variant so the proxy can prepend our 90s ring buffer
            var vUrl = state.selectedQuality === 'auto'
                ? (state.variants[0] && state.variants[0].url)
                : url;
            if (vUrl) {
                return vUrl + (vUrl.indexOf('?') === -1 ? '?' : '&') +
                    'resumeFrom=' + state.lastPlayingWallMs + '&_r=' + Date.now();
            }
        }
        return url + (url.indexOf('?') === -1 ? '?' : '&') + '_r=' + Date.now();
    }

    function performHardReconnect(mode, attemptNum) {
        if (!state.open || state.isVod || !state.channel || state.offlineError) return;
        var pt = RECONNECT_PLAYER_TYPES[(attemptNum - 1) % RECONNECT_PLAYER_TYPES.length];
        var label = mode === 'buffer' ? 'Resuming stream' : 'Reconnecting live';
        showStatus(label + ' (#' + attemptNum + ' · ' + pt + ')...');
        state.reconnecting = true;

        var adBlockOn = global.PureTvApp.getSetting('adBlock');
        var ll = global.PureTvApp.getSetting('lowLatency');
        var targetChannel = state.channel;

        global.PureTvApi.openLiveStream({
            channel: targetChannel,
            adBlock: adBlockOn,
            lowLatency: ll,
            playerType: pt
        }, function (err, res) {
            state.reconnecting = false;
            if (!state.open || state.channel !== targetChannel) return;
            if (err) {
                var isOffline = err.message && (err.message.indexOf('404') !== -1 || err.message.toLowerCase().indexOf('offline') !== -1);
                if (isOffline) {
                    state.offlineError = true;
                    stopWatchdog();
                    showStatus((state.streamInfo && state.streamInfo.userName || targetChannel) + ' went offline. Press Back to return.');
                    showBars(false);
                } else {
                    showStatus(label + ' (#' + attemptNum + ' retrying)...');
                }
                return;
            }
            state.sid = res.sid;
            state.masterUrl = res.masterUrl;
            state.variants = res.variants || [];
            startStatusPolling();

            var useResume = (mode === 'buffer' && state.hasEverPlayed && state.lastPlayingWallMs > 0);
            var nextUrl = getActiveUrl(useResume);
            if (nextUrl) playUrl(nextUrl, label + ' (#' + attemptNum + ')...');
        });
    }

    function showErrorCode(code, detail) {
        state.fatalError = true;
        var video = el('video-element');
        var rs = video ? video.readyState : -1;
        var ns = video ? video.networkState : -1;
        showStatus(code + ': ' + detail + ' [' + state.lastStrategy + ' rs=' + rs + ' ns=' + ns + '] — Press OK to retry or change Quality.');
        showBars(false);
        global.PureTvNav.focus(el('btn-play-pause'));
    }

    function triggerRecovery(reason, errCode) {
        if (!state.open || state.isVod || state.userPaused || state.offlineError || state.reconnecting) return;
        var video = el('video-element');
        if (!video) return;
        // Never kill a video element that actually has frames ready to play,
        // UNLESS the watchdog explicitly detected a real frame/time freeze!
        if (reason !== 'video-error' && reason !== 'frame-freeze' && video.readyState >= 3 && !state.isWaiting) return;

        var mode = getReconnectMode();
        state.reconnectAttempts++;
        state.lastRecoveryAt = Date.now();
        var n = state.reconnectAttempts;

        // Hard cap: NEVER cycle forever at a black screen. Show exact error code and stop.
        if (n > MAX_AUTO_RETRIES) {
            stopWatchdog();
            showErrorCode(errCode || 'E_STALL_TIMEOUT', 'Stream stalled after ' + MAX_AUTO_RETRIES + ' retries (' + reason + ')');
            return;
        }

        if (mode === 'realtime') {
            if (n === 1) {
                var freshUrl = getActiveUrl(false);
                if (freshUrl) playUrl(freshUrl, 'Reconnecting live (1/' + MAX_AUTO_RETRIES + ')...');
                else performHardReconnect('realtime', n);
            } else {
                performHardReconnect('realtime', n);
            }
        } else {
            if (n === 1 && state.hasEverPlayed && state.lastPlayingWallMs > 0) {
                var resumeUrl = getActiveUrl(true);
                if (resumeUrl) playUrl(resumeUrl, 'Resuming from cut (1/' + MAX_AUTO_RETRIES + ')...');
                else performHardReconnect('buffer', n);
            } else {
                performHardReconnect('buffer', n);
            }
        }
    }

    function startWatchdog() {
        stopWatchdog();
        if (state.isVod) return;
        state.lastVideoTime = -1;
        state.lastDecodedFrames = -1;
        state.lastBufferedEnd = -1;
        state.lastProgressAt = Date.now();
        state.lastRecoveryAt = Date.now();
        state.waitingSince = Date.now();
        state.reconnectAttempts = 0;

        state.watchdogTimer = setInterval(function () {
            if (!state.open || state.isVod || state.userPaused || state.offlineError || state.reconnecting) return;
            var video = el('video-element');
            if (!video) return;
            var now = Date.now();
            var cur = video.currentTime;
            var frames = typeof video.webkitDecodedFrameCount === 'number' ? video.webkitDecodedFrameCount : -1;

            // 1. Best signal on LG webOS: decoded video frame counter is actively ticking!
            if (frames > 0 && frames > state.lastDecodedFrames) {
                state.lastDecodedFrames = frames;
                if (!isNaN(cur) && cur > 0) state.lastVideoTime = cur;
                state.lastProgressAt = now;
                state.lastPlayingWallMs = now;
                state.hasEverPlayed = true;
                state.isWaiting = false;
                state.reconnectAttempts = 0;
                if (!state.isHoldingAd) hideStatus();
                return;
            }

            // 2. Second signal: currentTime is actively advancing!
            if (!isNaN(cur) && cur > 0 && Math.abs(cur - state.lastVideoTime) > 0.05) {
                state.lastVideoTime = cur;
                state.lastProgressAt = now;
                state.lastPlayingWallMs = now;
                state.hasEverPlayed = true;
                state.isWaiting = false;
                state.reconnectAttempts = 0;
                if (!state.isHoldingAd) hideStatus();
                return;
            }

            // 3. Fallback ONLY when webOS exposes neither decodedFrameCount nor currentTime (> 0):
            //    trust readyState >= 3 && !isWaiting so we don't falsely kill healthy playback.
            var hasFrameOrTimeSignal = (state.lastDecodedFrames > 0) || (state.lastVideoTime > 0);
            if (!hasFrameOrTimeSignal && !video.paused && video.readyState >= 3 && !state.isWaiting) {
                state.lastProgressAt = now;
                state.lastPlayingWallMs = now;
                state.hasEverPlayed = true;
                state.reconnectAttempts = 0;
                if (!state.isHoldingAd) hideStatus();
                return;
            }

            // If new segments are actively buffering in during initial load, don't yank the stream
            if (!state.hasEverPlayed) {
                try {
                    if (video.buffered && video.buffered.length > 0) {
                        var bEnd = video.buffered.end(video.buffered.length - 1);
                        if (bEnd > state.lastBufferedEnd + 0.25) {
                            state.lastBufferedEnd = bEnd;
                            state.lastProgressAt = now;
                            return;
                        }
                    }
                } catch (e) {}
            }

            // While the proxy is actively holding an ad window, don't thrash
            if (state.isHoldingAd) return;

            var mode = getReconnectMode();
            var stallThreshold = state.hasEverPlayed ? (mode === 'realtime' ? 8000 : 10000) : 15000;
            var retryInterval = 15000;
            var stalledMs = now - state.lastProgressAt;
            var sinceRecovery = now - state.lastRecoveryAt;

            if (state.reconnectAttempts === 0 && stalledMs >= stallThreshold) {
                var reason = state.hasEverPlayed ? (hasFrameOrTimeSignal ? 'frame-freeze' : 'mid-stall') : 'init-timeout';
                triggerRecovery(reason, state.hasEverPlayed ? 'E_STALL_MID' : 'E_STALL_INIT');
            } else if (state.reconnectAttempts > 0 && sinceRecovery >= retryInterval) {
                triggerRecovery('frame-freeze', 'E_STALL_RETRY');
            }
        }, 1000);
    }

    function startStatusPolling() {
        stopStatusPolling();
        if (!state.sid || state.isVod) return;
        state.statusTimer = setInterval(function () {
            if (!state.open || !state.sid) return;
            global.PureTvApi.getStreamStatus(state.sid, function (err, st) {
                if (err || !st) return;
                updateAdBlockPill(st.adBlockStatus);
                updateDelayBadge(st.delaySec);

                var wasHolding = state.isHoldingAd;
                var holding = (st.strategy === 'HOLD');
                var audioFallback = (st.strategy === 'AUDIO_FALLBACK');
                state.lastStrategy = st.strategy || 'UNKNOWN';
                state.isHoldingAd = holding;
                if (holding) {
                    if (!wasHolding) state.holdingAdSince = Date.now();
                    if (typeof st.adRemainingSec === 'number' && st.adRemainingSec > 0) {
                        showStatus('Ad break — ' + st.adRemainingSec + 's remaining');
                    } else {
                        var holdSec = Math.max(1, Math.round((Date.now() - state.holdingAdSince) / 1000));
                        showStatus('Blocking ad... (' + holdSec + 's)');
                    }
                } else {
                    if (wasHolding) {
                        state.holdingAdSince = 0;
                        state.lastProgressAt = Date.now();
                        var video = el('video-element');
                        if (state.isWaiting || (video && video.readyState < 3)) {
                            var resumeLiveUrl = getActiveUrl(false);
                            if (resumeLiveUrl) playUrl(resumeLiveUrl, 'Ad finished — resuming live...');
                        } else {
                            hideStatus();
                        }
                    }
                    if (audioFallback) {
                        var pill = el('player-adblock-pill');
                        if (pill) {
                            pill.className = 'adblock-pill status-ok';
                            pill.textContent = 'AD BLOCKED · AUDIO';
                        }
                    }
                }

                // In Real-Time Live mode, prevent severe silent drift beyond 25s
                if (!holding && !state.userPaused && state.hasEverPlayed &&
                    getReconnectMode() === 'realtime' &&
                    typeof st.delaySec === 'number' && st.delaySec > 25 &&
                    (Date.now() - state.lastRecoveryAt) > 30000) {
                    state.lastRecoveryAt = Date.now();
                    var liveUrl = getActiveUrl(false);
                    if (liveUrl) {
                        playUrl(liveUrl, 'Syncing to live edge...');
                    }
                }
            });
        }, 2500);
    }

    function stopStatusPolling() {
        if (state.statusTimer) { clearInterval(state.statusTimer); state.statusTimer = null; }
    }

    function destroyHls() {
        if (state.hls) {
            try { state.hls.destroy(); } catch (e) {}
            state.hls = null;
        }
        state.hlsMediaRecoveries = 0;
        state.hlsNetRecoveries = 0;
    }

    function playUrl(hlsUrl, statusLabel) {
        var video = el('video-element');
        if (!video) return;
        destroyHls();
        state.lastProgressAt = Date.now();
        state.lastDecodedFrames = -1;
        state.lastVideoTime = -1;
        state.isWaiting = true;
        state.waitingSince = Date.now();
        showStatus(statusLabel || 'Buffering stream...');
        try {
            video.pause();
            video.removeAttribute('src');
            video.load();
        } catch (e) {}

        // Prefer hls.js over MSE on webOS 4.0–25: supports BOTH Twitch's new HLS v6 fMP4
        // (#EXT-X-MAP .mp4 streams like summit1g/xqc) AND classic HLS v3 .ts streams!
        // enableWorker: false avoids file:// blob-Worker restrictions on LG webOS.
        if (global.Hls && global.Hls.isSupported()) {
            var HlsCtor = global.Hls;
            var hls = new HlsCtor({
                enableWorker: false,
                lowLatencyMode: false,
                backBufferLength: 30,
                maxBufferLength: 20,
                maxMaxBufferLength: 40,
                liveSyncDurationCount: 3,
                liveMaxLatencyDurationCount: 10,
                manifestLoadingTimeOut: 15000,
                manifestLoadingMaxRetry: 3,
                levelLoadingTimeOut: 15000,
                levelLoadingMaxRetry: 4,
                fragLoadingTimeOut: 15000,
                fragLoadingMaxRetry: 4,
                startLevel: -1
            });
            state.hls = hls;
            hls.on(HlsCtor.Events.MANIFEST_PARSED, function () {
                if (state.hls !== hls || !state.open) return;
                state.lastProgressAt = Date.now();
                var p = video.play();
                if (p && typeof p.catch === 'function') p.catch(function () {});
            });
            hls.on(HlsCtor.Events.FRAG_LOADED, function () {
                if (state.hls !== hls) return;
                state.lastProgressAt = Date.now();
            });
            hls.on(HlsCtor.Events.ERROR, function (evt, data) {
                if (state.hls !== hls || !state.open || !data || !data.fatal) return;
                var detail = data.details || 'fatal';
                if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && state.hlsNetRecoveries < 2) {
                    state.hlsNetRecoveries++;
                    hls.startLoad();
                    return;
                }
                if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR && state.hlsMediaRecoveries < 2) {
                    state.hlsMediaRecoveries++;
                    hls.recoverMediaError();
                    return;
                }
                if (!state.isVod && !state.offlineError) {
                    triggerRecovery('video-error', 'E_HLS_' + detail.toUpperCase());
                } else {
                    showErrorCode('E_HLS_' + detail.toUpperCase(), 'HLS playback error');
                }
            });
            hls.loadSource(hlsUrl);
            hls.attachMedia(video);
            return;
        }

        // Legacy fallback for webOS 3.5 without MSE
        video.src = hlsUrl;
        video.load();
        var playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(function () {});
        }
    }

    function applyQuality(choice) {
        state.fatalError = false;
        state.selectedQuality = choice;
        var badge = el('player-quality-badge');
        if (choice === 'auto') {
            if (badge) badge.textContent = 'Auto';
            playUrl(state.masterUrl);
        } else {
            var v = state.variants[choice];
            if (v) {
                if (badge) badge.textContent = v.label;
                playUrl(v.url);
            }
        }
        if (!state.isVod && !state.watchdogTimer) startWatchdog();
    }

    function cycleQuality(step) {
        if (state.variants.length === 0) return;
        var idx = state.selectedQuality === 'auto' ? -1 : state.selectedQuality;
        idx += step;
        if (idx < -1) idx = state.variants.length - 1;
        if (idx >= state.variants.length) idx = -1;
        applyQuality(idx === -1 ? 'auto' : idx);
        var label = idx === -1 ? 'Auto' : state.variants[idx].label;
        global.PureTvApp.toast('Quality: ' + label);
        showBars(true);
    }

    function toggleChat() {
        if (state.chatOpen && global.PureTvChat.isPaused()) global.PureTvChat.resume();
        setChatOpen(!state.chatOpen);
    }

    function setChatOpen(open) {
        state.chatOpen = open;
        var panel = el('chat-panel');
        var btn = el('btn-toggle-chat');
        if (panel) {
            if (state.chatOpen) panel.classList.remove('hidden');
            else panel.classList.add('hidden');
        }
        if (btn) {
            if (state.chatOpen) btn.classList.add('active');
            else btn.classList.remove('active');
        }
        global.PureTvApp.setSetting('chatOpen', state.chatOpen);
    }

    var DOUBLE_PRESS_MS = 450;

    function enterChatFocus() {
        if (state.isVod) return;
        if (!state.chatOpen) setChatOpen(true);
        hideBars();
        global.PureTvChat.pause();
    }

    function exitChatFocus() {
        global.PureTvChat.resume();
    }

    function togglePlayPause() {
        var video = el('video-element');
        var btn = el('btn-play-pause');
        if (!video) return;
        if (state.fatalError && !state.isVod && state.streamInfo) {
            openLive(state.streamInfo);
            return;
        }
        if (video.paused || state.userPaused) {
            state.userPaused = false;
            resetWatchdogProgress();
            // Mirror macos branch: unpausing a live stream rejoins at the live edge
            if (!state.isVod && state.wasPausedLive) {
                state.wasPausedLive = false;
                rejoinLive();
            } else {
                video.play();
            }
            if (btn) btn.textContent = 'Pause';
        } else {
            state.userPaused = true;
            video.pause();
            if (!state.isVod) state.wasPausedLive = true;
            if (btn) btn.textContent = 'Play';
        }
        showBars(true);
    }

    function rejoinLive() {
        if (state.isVod) return;
        var url = state.selectedQuality === 'auto'
            ? state.masterUrl
            : (state.variants[state.selectedQuality] && state.variants[state.selectedQuality].url);
        if (url) {
            playUrl(url + (url.indexOf('?') === -1 ? '?' : '&') + '_r=' + Date.now());
            global.PureTvApp.toast('Rejoined at live edge');
        }
    }

    function openQualityModal() {
        var modal = el('quality-modal');
        var list = el('quality-list');
        if (!modal || !list) return;
        state.qualityModalOpen = true;
        list.innerHTML = '';

        function makeOption(label, value) {
            var btn = document.createElement('button');
            btn.className = 'player-modal-item focusable' + (state.selectedQuality === value ? ' active' : '');
            btn.textContent = label;
            btn.onclick = function () {
                closeQualityModal();
                applyQuality(value);
                showBars(true);
            };
            list.appendChild(btn);
        }

        makeOption('Auto (Recommended)', 'auto');
        for (var i = 0; i < state.variants.length; i++) {
            makeOption(state.variants[i].label, i);
        }

        modal.classList.remove('hidden');
        global.PureTvNav.setScope(modal);
        global.PureTvNav.focusFirst(modal);
    }

    function closeQualityModal() {
        var modal = el('quality-modal');
        if (modal) modal.classList.add('hidden');
        state.qualityModalOpen = false;
        global.PureTvNav.setScope(el('player-overlay'));
        global.PureTvNav.focus(el('btn-quality'));
    }

    var CHAT_SIZE_OPTIONS = [
        { label: 'Small (17px)', value: 'sm' },
        { label: 'Medium (20px)', value: 'md' },
        { label: 'Large (24px)', value: 'lg' },
        { label: 'Extra Large (29px)', value: 'xl' }
    ];

    function openChatSizeModal() {
        var modal = el('chat-size-modal');
        var list = el('chat-size-list');
        if (!modal || !list) return;
        state.chatSizeModalOpen = true;
        var current = global.PureTvApp.getSetting('chatSize') || 'md';
        list.innerHTML = '';

        for (var i = 0; i < CHAT_SIZE_OPTIONS.length; i++) {
            (function (opt) {
                var btn = document.createElement('button');
                btn.className = 'player-modal-item focusable' + (current === opt.value ? ' active' : '');
                btn.textContent = opt.label;
                btn.onclick = function () {
                    global.PureTvApp.setSetting('chatSize', opt.value);
                    global.PureTvChat.setSize(opt.value);
                    global.PureTvApp.toast('Chat Font: ' + opt.label);
                    closeChatSizeModal();
                    showBars(true);
                };
                list.appendChild(btn);
            })(CHAT_SIZE_OPTIONS[i]);
        }

        modal.classList.remove('hidden');
        global.PureTvNav.setScope(modal);
        global.PureTvNav.focusFirst(modal);
    }

    function closeChatSizeModal() {
        var modal = el('chat-size-modal');
        if (modal) modal.classList.add('hidden');
        state.chatSizeModalOpen = false;
        global.PureTvNav.setScope(el('player-overlay'));
        global.PureTvNav.focus(el('btn-chat-size'));
    }

    function handlePlayerKey(code, evt) {
        var K = global.PureTvNav.KEYS;
        if (!state.open) return false;

        if (state.qualityModalOpen) {
            if (code === K.BACK_WEBOS || code === K.ESCAPE || code === K.BACKSPACE) {
                closeQualityModal();
                return true;
            }
            return false; // Let spatial-nav move inside modal
        }

        if (state.chatSizeModalOpen) {
            if (code === K.BACK_WEBOS || code === K.ESCAPE || code === K.BACKSPACE) {
                closeChatSizeModal();
                return true;
            }
            return false;
        }

        if (code === K.BACK_WEBOS || code === K.ESCAPE || code === K.BACKSPACE) {
            if (global.PureTvChat.isPaused()) {
                exitChatFocus();
            } else if (state.barsVisible) {
                hideBars();
            } else {
                closePlayer();
            }
            return true;
        }

        // Chat focus mode: chat is frozen and Up/Down walk through messages.
        if (global.PureTvChat.isPaused()) {
            if (code === K.UP) { global.PureTvChat.moveSelection(-1); return true; }
            if (code === K.DOWN) { global.PureTvChat.moveSelection(1); return true; }
            if (code === K.CH_UP) { global.PureTvChat.moveSelection(-8); return true; }
            if (code === K.CH_DOWN) { global.PureTvChat.moveSelection(8); return true; }
            if (code === K.LEFT || code === K.ENTER) { exitChatFocus(); return true; }
            if (code === K.RIGHT) return true;
        }

        if (code === K.RED) { toggleChat(); return true; }
        if (code === K.GREEN) { showBars(false); openQualityModal(); return true; }
        if (code === K.YELLOW) {
            var nextLL = !global.PureTvApp.getSetting('lowLatency');
            global.PureTvApp.setSetting('lowLatency', nextLL);
            global.PureTvApp.toast('Low Latency: ' + (nextLL ? 'On' : 'Off'));
            if (!state.isVod && state.streamInfo) openLive(state.streamInfo);
            return true;
        }
        if (code === K.PLAY || code === K.PAUSE || code === K.PLAY_PAUSE) {
            togglePlayPause();
            return true;
        }
        if (code === K.STOP) { closePlayer(); return true; }
        if (code === K.FF) { cycleQuality(1); return true; }
        if (code === K.RW) { cycleQuality(-1); return true; }
        if (code === K.CH_UP) { global.PureTvApp.flipChannel(1); return true; }
        if (code === K.CH_DOWN) { global.PureTvApp.flipChannel(-1); return true; }

        if (!state.barsVisible) {
            if (code === K.RIGHT) {
                if (evt && evt.repeat) return true; // a held key is not a double-tap
                var now = Date.now();
                if (now - state.lastRightAt < DOUBLE_PRESS_MS) {
                    state.lastRightAt = 0;
                    enterChatFocus();
                } else {
                    state.lastRightAt = now;
                    toggleChat();
                }
                return true;
            }
            if (code === K.LEFT) {
                state.lastRightAt = 0;
                toggleChat();
                return true;
            }
            if (code === K.ENTER || code === K.UP || code === K.DOWN) {
                showBars(true);
                global.PureTvNav.focus(el('btn-play-pause'));
                return true;
            }
        } else {
            showBars(true);
        }

        return false;
    }

    function bindStaticEvents() {
        var video = el('video-element');
        if (video) {
            video.addEventListener('playing', function () {
                state.lastProgressAt = Date.now();
                state.isWaiting = false;
                state.hasEverPlayed = true;
                state.reconnectAttempts = 0;
                if (!state.isHoldingAd) hideStatus();
            });
            video.addEventListener('loadedmetadata', function () { state.lastProgressAt = Date.now(); });
            video.addEventListener('loadeddata', function () { state.lastProgressAt = Date.now(); });
            video.addEventListener('canplay', function () {
                state.lastProgressAt = Date.now();
                state.isWaiting = false;
            });
            video.addEventListener('waiting', function () {
                state.isWaiting = true;
                state.waitingSince = Date.now();
                if (!state.userPaused && !state.isHoldingAd && state.reconnectAttempts === 0) {
                    showStatus('Buffering...');
                }
            });
            video.addEventListener('error', function () {
                if (!state.open) return;
                var code = video.error ? video.error.code : 0;
                var codeName = MEDIA_ERR_NAMES[code] || ('E_MEDIA_' + code);
                if (!state.isVod && !state.offlineError) {
                    triggerRecovery('video-error', codeName);
                } else {
                    showErrorCode(codeName, 'Video decoder error');
                }
            });
        }
        el('btn-play-pause').onclick = togglePlayPause;
        el('btn-live-edge').onclick = rejoinLive;
        el('btn-quality').onclick = openQualityModal;
        el('btn-toggle-chat').onclick = toggleChat;
        var chatSizeBtn = el('btn-chat-size');
        if (chatSizeBtn) chatSizeBtn.onclick = openChatSizeModal;
        var chatHeaderFontBtn = el('btn-chat-font-header');
        if (chatHeaderFontBtn) chatHeaderFontBtn.onclick = openChatSizeModal;
        el('btn-reconnect-mode').onclick = toggleReconnectMode;
        el('btn-low-latency').onclick = function () {
            var nextLL = !global.PureTvApp.getSetting('lowLatency');
            global.PureTvApp.setSetting('lowLatency', nextLL);
            global.PureTvApp.toast('Low Latency: ' + (nextLL ? 'On' : 'Off'));
            if (!state.isVod && state.streamInfo) openLive(state.streamInfo);
        };
        el('btn-channel-info').onclick = function () {
            var login = state.channel;
            closePlayer();
            if (login) global.PureTvApp.openChannel(login);
        };
        el('btn-player-back').onclick = closePlayer;

        // Clicking video with LG Magic Remote toggles bars
        el('video-element').onclick = function () {
            if (state.barsVisible) hideBars();
            else showBars(true);
        };
    }

    function openLive(stream) {
        state.open = true;
        state.isVod = false;
        state.channel = stream.userLogin;
        state.streamInfo = stream;
        state.wasPausedLive = false;
        state.userPaused = false;
        state.offlineError = false;
        state.isHoldingAd = false;
        state.hasEverPlayed = false;
        state.isWaiting = true;
        state.fatalError = false;
        state.lastStrategy = 'INIT';
        state.lastPlayingWallMs = 0;
        state.selectedQuality = 'auto';
        stopWatchdog();

        var overlay = el('player-overlay');
        overlay.classList.remove('hidden');
        el('player-live-pill').textContent = 'LIVE';
        el('player-channel-name').textContent = stream.userName || stream.userLogin;
        el('player-stream-title').textContent = stream.title || '';
        el('player-viewers').textContent = formatViewers(stream.viewerCount);
        el('player-quality-badge').textContent = 'Auto';
        el('btn-play-pause').textContent = 'Pause';
        el('btn-live-edge').classList.remove('hidden');
        updateReconnectButton();

        var ll = global.PureTvApp.getSetting('lowLatency');
        var llBtn = el('btn-low-latency');
        if (ll) llBtn.classList.add('active'); else llBtn.classList.remove('active');

        state.chatOpen = !!global.PureTvApp.getSetting('chatOpen');
        var chatPanel = el('chat-panel');
        if (state.chatOpen) {
            chatPanel.classList.remove('hidden');
            el('btn-toggle-chat').classList.add('active');
        } else {
            chatPanel.classList.add('hidden');
            el('btn-toggle-chat').classList.remove('active');
        }
        global.PureTvChat.setSize(global.PureTvApp.getSetting('chatSize'));
        global.PureTvChat.connect(stream.userLogin, stream.userId, global.PureTvApp.getAuth());

        global.PureTvNav.setScope(overlay);
        global.PureTvNav.setKeyHandler(handlePlayerKey);
        showBars(true);
        global.PureTvNav.focus(el('btn-play-pause'));

        var adBlockOn = global.PureTvApp.getSetting('adBlock');
        updateAdBlockPill(adBlockOn ? 'UNKNOWN' : 'DISABLED');
        showStatus('Resolving ad-free stream...');

        global.PureTvApi.openLiveStream({
            channel: stream.userLogin,
            adBlock: adBlockOn,
            lowLatency: ll
        }, function (err, res) {
            if (!state.open || state.channel !== stream.userLogin) return;
            if (err) {
                updateAdBlockPill('AD_BLOCK_OFF');
                var isOffline = err.message && (err.message.indexOf('404') !== -1 || err.message.toLowerCase().indexOf('offline') !== -1);
                state.offlineError = !!isOffline;
                if (isOffline) {
                    showStatus((stream.userName || stream.userLogin) + ' is offline right now. Press Back to refresh.');
                    showBars(false);
                } else {
                    showErrorCode('E_OPEN_FAIL', err.message || 'Proxy open failed');
                }
                return;
            }
            state.sid = res.sid;
            state.masterUrl = res.masterUrl;
            state.variants = res.variants || [];
            startStatusPolling();
            startWatchdog();

            var pref = global.PureTvApp.getSetting('defaultQuality');
            if (pref === 'source' && state.variants.length > 0) {
                applyQuality(0);
            } else {
                applyQuality('auto');
            }
        });
    }

    function openVod(vod) {
        state.open = true;
        state.isVod = true;
        state.channel = vod.userLogin;
        state.streamInfo = null;
        state.sid = null;
        state.selectedQuality = 'auto';

        var overlay = el('player-overlay');
        overlay.classList.remove('hidden');
        el('player-live-pill').textContent = 'VOD';
        el('player-delay-badge').classList.add('hidden');
        el('player-adblock-pill').classList.add('hidden');
        el('player-channel-name').textContent = vod.userName || vod.userLogin || 'VOD';
        el('player-stream-title').textContent = vod.title || '';
        el('player-viewers').textContent = '';
        el('btn-live-edge').classList.add('hidden');
        el('chat-panel').classList.add('hidden');
        global.PureTvChat.disconnect();

        global.PureTvNav.setScope(overlay);
        global.PureTvNav.setKeyHandler(handlePlayerKey);
        showBars(true);
        global.PureTvNav.focus(el('btn-play-pause'));
        showStatus('Loading VOD...');

        var auth = global.PureTvApp.getAuth();
        global.PureTvApi.openVod(vod.id, auth ? auth.token : null, function (err, res) {
            if (!state.open) return;
            if (err) {
                showStatus('Failed to open VOD: ' + err.message);
                showBars(false);
                return;
            }
            state.masterUrl = res.masterUrl;
            state.variants = res.variants || [];
            applyQuality('auto');
        });
    }

    function closePlayer() {
        state.open = false;
        state.qualityModalOpen = false;
        state.chatSizeModalOpen = false;
        state.isHoldingAd = false;
        stopStatusPolling();
        stopWatchdog();
        destroyHls();
        if (state.barsTimer) { clearTimeout(state.barsTimer); state.barsTimer = null; }
        global.PureTvChat.disconnect();

        var video = el('video-element');
        if (video) {
            try {
                video.pause();
                video.removeAttribute('src');
                video.load();
            } catch (e) {}
        }

        el('player-adblock-pill').classList.remove('hidden');
        el('quality-modal').classList.add('hidden');
        var csm = el('chat-size-modal');
        if (csm) csm.classList.add('hidden');
        el('player-overlay').classList.add('hidden');
        global.PureTvNav.setScope(null);
        global.PureTvNav.setKeyHandler(null);
        if (global.PureTvApp && global.PureTvApp.onPlayerClosed) {
            global.PureTvApp.onPlayerClosed();
        } else {
            global.PureTvNav.focusFirst(el('screen-container'));
        }
    }

    bindStaticEvents();

    global.PureTvPlayer = {
        openLive: openLive,
        openVod: openVod,
        close: closePlayer,
        isOpen: function () { return state.open; },
        getCurrentChannel: function () { return state.channel; }
    };
})(window);
