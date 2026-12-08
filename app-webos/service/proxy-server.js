'use strict';

var http = require('http');
var https = require('https');
var url = require('url');
var querystring = require('querystring');
var zlib = require('zlib');
var adblock = require('./adblock');

var CLIENT_ID = '0d3t2yyq8nxwbspxvxms81jcgq46l0';
var GQL_CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
var GQL_ENDPOINT = 'https://gql.twitch.tv/gql';
var HELIX_BASE = 'https://api.twitch.tv/helix';
var AUTH_BASE = 'https://id.twitch.tv/oauth2';
var USHER_BASE = 'https://usher.ttvnw.net/api/channel/hls';
var USHER_VOD_BASE = 'https://usher.ttvnw.net/vod';

var PRIMARY_PLAYER_TYPE = 'popout';
// Ordered ad-skip backup chain (only invoked when primary popout playlist has ads):
// 1. web/embed (direct Twitch 1080p60, usually ad-free)
// 2. luminous-eu (non-ad region proxy -> full 1080p60 ad-free even during 3-min broadcaster midrolls!)
// 3. luminous-as (secondary non-ad region proxy -> full 1080p60 ad-free)
// 4. web/autoplay (direct Twitch 360p clean fallback)
// 5. android/autoplay (direct mobile 360p clean fallback)
// 6. web/site (last resort)
var BACKUP_PROFILES = [
    { type: 'gql', platform: 'web', playerType: 'embed', clientId: GQL_CLIENT_ID },
    { type: 'proxy', name: 'luminous-eu', baseUrl: 'https://eu.luminous.dev/live/' },
    { type: 'proxy', name: 'luminous-as', baseUrl: 'https://as.luminous.dev/live/' },
    { type: 'gql', platform: 'web', playerType: 'autoplay', clientId: GQL_CLIENT_ID },
    { type: 'gql', platform: 'android', playerType: 'autoplay', clientId: 'kd1unb4b3q4t58fwlpcbzcbnm76a8fp' },
    { type: 'gql', platform: 'web', playerType: 'site', clientId: GQL_CLIENT_ID }
];
var BACKUP_CACHE_TTL_MS = 600000; // 10 min: never expire a working Luminous/embed stream mid-ad!
var BACKUP_FAIL_BACKOFF_MS = 5000;
var BACKUP_TIMEOUT_MS = 6000;

// Persistent Keep-Alive agents eliminate TCP + TLS re-handshakes on every 2s HLS refresh.
var httpKeepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30000 });
var httpsKeepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30000 });

var PLAYBACK_ACCESS_TOKEN_QUERY =
    'query PlaybackAccessToken_Template($login: String!, $isLive: Boolean!, $vodID: ID!, $isVod: Boolean!, $playerType: String!, $platform: String!) { ' +
    'streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isLive) { value signature __typename } ' +
    'videoPlaybackAccessToken(id: $vodID, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) @include(if: $isVod) { value signature __typename } }';

// ---- HTTP/HTTPS request helper (Node 6+ compatible, handles gzip/redirects) --

function fetchUrl(targetUrl, options, callback) {
    if (typeof options === 'function') {
        callback = options;
        options = {};
    }
    options = options || {};
    var redirectsLeft = typeof options.redirects === 'number' ? options.redirects : 3;
    var parsed = url.parse(targetUrl);
    var isHttps = parsed.protocol === 'https:';
    var mod = isHttps ? https : http;
    var method = options.method || 'GET';
    var headers = {};
    if (options.headers) {
        var keys = Object.keys(options.headers);
        for (var i = 0; i < keys.length; i++) {
            headers[keys[i]] = options.headers[keys[i]];
        }
    }
    if (!headers['Accept-Encoding']) headers['Accept-Encoding'] = 'gzip, deflate';
    if (!headers['User-Agent']) headers['User-Agent'] = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36';

    var bodyBuf = null;
    if (options.body !== undefined && options.body !== null) {
        bodyBuf = Buffer.isBuffer(options.body) ? options.body : new Buffer(String(options.body), 'utf8');
        headers['Content-Length'] = bodyBuf.length;
    }

    var reqOpts = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.path,
        method: method,
        headers: headers,
        agent: isHttps ? httpsKeepAliveAgent : httpKeepAliveAgent
    };

    var done = false;
    function finish(err, res) {
        if (done) return;
        done = true;
        callback(err, res);
    }

    var req = mod.request(reqOpts, function (res) {
        var status = res.statusCode || 0;
        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
            res.headers.location && redirectsLeft > 0) {
            res.resume();
            var nextUrl = url.resolve(targetUrl, res.headers.location);
            var nextOpts = {
                method: status === 303 ? 'GET' : method,
                headers: options.headers,
                body: status === 303 ? null : options.body,
                timeout: options.timeout,
                redirects: redirectsLeft - 1
            };
            fetchUrl(nextUrl, nextOpts, finish);
            return;
        }

        var chunks = [];
        res.on('data', function (chunk) { chunks.push(chunk); });
        res.on('end', function () {
            var rawBuf = Buffer.concat(chunks);
            var enc = (res.headers['content-encoding'] || '').toLowerCase();
            function deliver(buf) {
                finish(null, {
                    status: status,
                    headers: res.headers,
                    body: buf.toString('utf8')
                });
            }
            if (enc === 'gzip') {
                zlib.gunzip(rawBuf, function (zErr, unzipped) {
                    deliver(zErr ? rawBuf : unzipped);
                });
            } else if (enc === 'deflate') {
                zlib.inflate(rawBuf, function (zErr, unzipped) {
                    deliver(zErr ? rawBuf : unzipped);
                });
            } else {
                deliver(rawBuf);
            }
        });
    });

    req.on('error', function (err) {
        finish(err);
    });

    var timeoutMs = options.timeout || 10000;
    req.setTimeout(timeoutMs, function () {
        req.abort();
        finish(new Error('Request timed out after ' + timeoutMs + 'ms'));
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
}

// ---- Twitch Playback Token + Usher helpers -----------------------------------

function fetchPlaybackToken(params, callback) {
    var reqBody = JSON.stringify({
        operationName: 'PlaybackAccessToken_Template',
        query: PLAYBACK_ACCESS_TOKEN_QUERY,
        variables: {
            isLive: !!params.isLive,
            login: params.login || '',
            isVod: !!params.isVod,
            vodID: params.vodID || '',
            playerType: params.playerType || PRIMARY_PLAYER_TYPE,
            platform: params.platform || 'web'
        }
    });
    var headers = {
        'Client-ID': params.clientId || GQL_CLIENT_ID,
        'Content-Type': 'application/json'
    };
    if (params.oauthToken) {
        headers['Authorization'] = 'OAuth ' + params.oauthToken;
    }

    fetchUrl(GQL_ENDPOINT, {
        method: 'POST',
        headers: headers,
        body: reqBody,
        timeout: params.timeout || 8000
    }, function (err, res) {
        if (err) return callback(err);
        if (res.status < 200 || res.status >= 300) {
            return callback(new Error('GQL token HTTP ' + res.status));
        }
        var parsed;
        try {
            parsed = JSON.parse(res.body);
        } catch (e) {
            return callback(new Error('Invalid GQL token JSON'));
        }
        var tok = params.isVod
            ? (parsed.data && parsed.data.videoPlaybackAccessToken)
            : (parsed.data && parsed.data.streamPlaybackAccessToken);
        if (!tok || !tok.value || !tok.signature) {
            return callback(new Error('No playback token returned'));
        }
        callback(null, tok);
    });
}

function buildLiveMasterUrl(channelLogin, tok) {
    var p = Math.floor(100000 + Math.random() * 899999);
    return USHER_BASE + '/' + encodeURIComponent(channelLogin.toLowerCase()) + '.m3u8' +
        '?sig=' + encodeURIComponent(tok.signature) +
        '&token=' + encodeURIComponent(tok.value) +
        '&allow_source=true' +
        '&allow_audio_only=true' +
        '&allow_spectre=false' +
        '&fast_bread=true' +
        '&p=' + p +
        '&player_backend=mediaplayer' +
        '&playlist_include_framerate=true' +
        '&reassignments_supported=true' +
        '&supported_codecs=avc1' +
        '&transcode_mode=cbr_v1';
}

function buildVodMasterUrl(vodId, tok) {
    var p = Math.floor(100000 + Math.random() * 899999);
    return USHER_VOD_BASE + '/' + encodeURIComponent(vodId) + '.m3u8' +
        '?nauthsig=' + encodeURIComponent(tok.signature) +
        '&nauth=' + encodeURIComponent(tok.value) +
        '&allow_source=true' +
        '&allow_audio_only=true' +
        '&p=' + p +
        '&player_backend=mediaplayer' +
        '&playlist_include_framerate=true' +
        '&supported_codecs=avc1';
}

function resolveMasterPlaylist(channelLogin, oauthToken, playerType, timeoutMs, callback, platform, clientId) {
    fetchPlaybackToken({
        isLive: true,
        isVod: false,
        login: channelLogin.toLowerCase(),
        playerType: playerType || PRIMARY_PLAYER_TYPE,
        platform: platform || 'web',
        clientId: clientId || GQL_CLIENT_ID,
        oauthToken: oauthToken || null,
        timeout: timeoutMs || 8000
    }, function (err, tok) {
        if (err) return callback(err);
        var masterUrl = buildLiveMasterUrl(channelLogin, tok);
        fetchUrl(masterUrl, { timeout: timeoutMs || 8000 }, function (uErr, uRes) {
            if (uErr) return callback(uErr);
            if (uRes.status === 404) {
                var offErr = new Error('Channel is offline');
                offErr.statusCode = 404;
                return callback(offErr);
            }
            if (uRes.status < 200 || uRes.status >= 300) {
                return callback(new Error('Usher HTTP ' + uRes.status + ': ' + (uRes.body || '').substring(0, 160)));
            }
            if ((uRes.body || '').trim().indexOf('#EXTM3U') !== 0) {
                return callback(new Error('Usher returned non-HLS response'));
            }
            callback(null, {
                masterUrl: masterUrl,
                rawContent: uRes.body,
                variants: adblock.HlsMasterParser.parseVariants(uRes.body)
            });
        });
    });
}

// ---- BackupStreamResolver (VAFT backup player-type swap) ---------------------

function BackupStreamResolver() {
    this.masterCache = {};
    this.failedAt = {};
}

BackupStreamResolver.prototype.resolveAdFree = function (channelLogin, resolution, frameRate, callback) {
    var self = this;
    var now = Date.now();
    var idx = 0;

    function tryNext() {
        if (idx >= BACKUP_PROFILES.length) return callback(null, null);
        var prof = BACKUP_PROFILES[idx++];
        var label = prof.type === 'proxy' ? prof.name : (prof.platform + '/' + prof.playerType);
        var key = channelLogin + '|' + label;

        self._getMaster(key, channelLogin, prof, now, function (master) {
            if (!master) return tryNext();
            var variantUrl = adblock.HlsMasterParser.selectVariantUrl(master, resolution, frameRate);
            if (!variantUrl) return tryNext();

            fetchUrl(variantUrl, { timeout: BACKUP_TIMEOUT_MS }, function (err, res) {
                if (err || res.status < 200 || res.status >= 300 || (res.body || '').trim().indexOf('#EXTM3U') !== 0) {
                    delete self.masterCache[key];
                    return tryNext();
                }
                if (!adblock.AdMarkers.containsAds(res.body)) {
                    return callback(null, {
                        playerType: label,
                        mediaPlaylist: res.body
                    });
                }
                tryNext();
            });
        });
    }

    tryNext();
};

BackupStreamResolver.prototype._getMaster = function (key, channelLogin, prof, now, callback) {
    var self = this;
    var cached = self.masterCache[key];
    if (cached && (now - cached.fetchedAt) < BACKUP_CACHE_TTL_MS) {
        return callback(cached.master);
    }
    delete self.masterCache[key];

    var failed = self.failedAt[key];
    if (failed && (now - failed) < BACKUP_FAIL_BACKOFF_MS) {
        return callback(null);
    }
    delete self.failedAt[key];

    function onMaster(err, rawMaster) {
        if (err || !rawMaster) {
            self.failedAt[key] = Date.now();
            return callback(null);
        }
        self.masterCache[key] = { master: rawMaster, fetchedAt: Date.now() };
        var keys = Object.keys(self.masterCache);
        if (keys.length > 24) delete self.masterCache[keys[0]];
        callback(rawMaster);
    }

    if (prof.type === 'proxy') {
        var proxyUrl = prof.baseUrl + encodeURIComponent(channelLogin.toLowerCase()) +
            '?allow_source=true&allow_audio_only=true&fast_bread=true';
        return fetchUrl(proxyUrl, { timeout: BACKUP_TIMEOUT_MS }, function (err, res) {
            if (err || res.status < 200 || res.status >= 300 || (res.body || '').trim().indexOf('#EXTM3U') !== 0) {
                return onMaster(err || new Error('Proxy HTTP ' + (res && res.status)), null);
            }
            onMaster(null, res.body);
        });
    }

    resolveMasterPlaylist(channelLogin, null, prof.playerType, BACKUP_TIMEOUT_MS, function (err, res) {
        onMaster(err, res && res.rawContent);
    }, prof.platform, prof.clientId);
};

// ---- Emotes cache (7TV, BTTV, FFZ) ------------------------------------------

var globalEmotesCache = null;
var channelEmotesCache = {};

function fetchJsonSafe(targetUrl, callback) {
    fetchUrl(targetUrl, { timeout: 5000 }, function (err, res) {
        if (err || res.status < 200 || res.status >= 300) return callback(null);
        try {
            callback(JSON.parse(res.body));
        } catch (e) {
            callback(null);
        }
    });
}

function loadGlobalEmotes(callback) {
    if (globalEmotesCache) return callback(globalEmotesCache);
    var map = {};
    var pending = 2;
    function doneOne() {
        pending--;
        if (pending === 0) {
            globalEmotesCache = map;
            callback(map);
        }
    }
    fetchJsonSafe('https://api.betterttv.net/3/cached/emotes/global', function (data) {
        if (Array.isArray(data)) {
            for (var i = 0; i < data.length; i++) {
                if (data[i].code && data[i].id) {
                    map[data[i].code] = 'https://cdn.betterttv.net/emote/' + data[i].id + '/2x';
                }
            }
        }
        doneOne();
    });
    fetchJsonSafe('https://7tv.io/v3/emote-sets/global', function (data) {
        if (data && Array.isArray(data.emotes)) {
            for (var i = 0; i < data.emotes.length; i++) {
                var e = data.emotes[i];
                if (e.name && e.id) {
                    map[e.name] = 'https://cdn.7tv.app/emote/' + e.id + '/2x.webp';
                }
            }
        }
        doneOne();
    });
}

function loadChannelEmotes(channelId, channelLogin, callback) {
    var cacheKey = channelId || channelLogin;
    if (cacheKey && channelEmotesCache[cacheKey] && (Date.now() - channelEmotesCache[cacheKey].at) < 600000) {
        return callback(channelEmotesCache[cacheKey].map);
    }
    loadGlobalEmotes(function (globals) {
        var map = {};
        var gKeys = Object.keys(globals);
        for (var g = 0; g < gKeys.length; g++) map[gKeys[g]] = globals[gKeys[g]];

        if (!channelId && !channelLogin) return callback(map);
        var pending = 3;
        function doneOne() {
            pending--;
            if (pending === 0) {
                if (cacheKey) channelEmotesCache[cacheKey] = { at: Date.now(), map: map };
                callback(map);
            }
        }

        if (channelId) {
            fetchJsonSafe('https://api.betterttv.net/3/cached/users/twitch/' + encodeURIComponent(channelId), function (data) {
                if (data) {
                    var list = [].concat(data.channelEmotes || [], data.sharedEmotes || []);
                    for (var i = 0; i < list.length; i++) {
                        if (list[i].code && list[i].id) {
                            map[list[i].code] = 'https://cdn.betterttv.net/emote/' + list[i].id + '/2x';
                        }
                    }
                }
                doneOne();
            });
            fetchJsonSafe('https://7tv.io/v3/users/twitch/' + encodeURIComponent(channelId), function (data) {
                var emotes = data && data.emote_set && data.emote_set.emotes;
                if (Array.isArray(emotes)) {
                    for (var i = 0; i < emotes.length; i++) {
                        if (emotes[i].name && emotes[i].id) {
                            map[emotes[i].name] = 'https://cdn.7tv.app/emote/' + emotes[i].id + '/2x.webp';
                        }
                    }
                }
                doneOne();
            });
        } else {
            doneOne();
            doneOne();
        }

        if (channelLogin) {
            fetchJsonSafe('https://api.frankerfacez.com/v1/room/' + encodeURIComponent(channelLogin.toLowerCase()), function (data) {
                if (data && data.sets) {
                    var setKeys = Object.keys(data.sets);
                    for (var s = 0; s < setKeys.length; s++) {
                        var ems = data.sets[setKeys[s]].emoticons || [];
                        for (var i = 0; i < ems.length; i++) {
                            var urls = ems[i].urls || {};
                            var u = urls['2'] || urls['1'] || urls['4'];
                            if (ems[i].name && u) {
                                map[ems[i].name] = u.indexOf('//') === 0 ? ('https:' + u) : u;
                            }
                        }
                    }
                }
                doneOne();
            });
        } else {
            doneOne();
        }
    });
}

// ---- Live delay estimation from #EXT-X-PROGRAM-DATE-TIME ---------------------

function estimateDelaySeconds(playlist) {
    if (!playlist) return null;
    var lines = playlist.split('\n');
    var lastDateMs = null;
    var segAfterDate = 0;
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (line.indexOf('#EXT-X-PROGRAM-DATE-TIME:') === 0) {
            var iso = line.substring('#EXT-X-PROGRAM-DATE-TIME:'.length).trim();
            var ms = Date.parse(iso);
            if (!isNaN(ms)) {
                lastDateMs = ms;
                segAfterDate = 0;
            }
        } else if (lastDateMs !== null && line.indexOf('#EXTINF:') === 0) {
            var d = parseFloat(line.substring('#EXTINF:'.length));
            if (!isNaN(d)) segAfterDate += d;
        }
    }
    if (lastDateMs === null) return null;
    var liveEdgeMs = lastDateMs + segAfterDate * 1000;
    var diffSec = (Date.now() - liveEdgeMs) / 1000;
    if (diffSec < 0) diffSec = 0;
    if (diffSec > 120) return null;
    return Math.round(diffSec * 10) / 10;
}

// ---- Rolling 90-second segment ring buffer (for Aggressive Resume mode) -----

var MAX_HISTORY_SEGMENTS = 45; // ~90 seconds of 2s Twitch segments

function SegmentRingBuffer() {
    this.byChannel = {};
}

SegmentRingBuffer.prototype._extractSegments = function (playlist) {
    var lines = playlist.replace(/\r\n/g, '\n').split('\n');
    var mapLine = null;
    var targetDur = '2';
    var version = '3';
    var segs = [];
    var pendingDateMs = null;
    var pendingDateLine = null;
    var pendingExtinf = '#EXTINF:2.000,live';

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;
        if (line.indexOf('#EXT-X-MAP:') === 0) {
            mapLine = line;
        } else if (line.indexOf('#EXT-X-TARGETDURATION:') === 0) {
            targetDur = line.substring('#EXT-X-TARGETDURATION:'.length).trim() || '2';
        } else if (line.indexOf('#EXT-X-VERSION:') === 0) {
            version = line.substring('#EXT-X-VERSION:'.length).trim() || '3';
        } else if (line.indexOf('#EXT-X-PROGRAM-DATE-TIME:') === 0) {
            pendingDateLine = line;
            var ms = Date.parse(line.substring('#EXT-X-PROGRAM-DATE-TIME:'.length).trim());
            pendingDateMs = isNaN(ms) ? null : ms;
        } else if (line.indexOf('#EXTINF:') === 0) {
            pendingExtinf = line;
        } else if (line.charAt(0) !== '#') {
            segs.push({
                uri: line,
                extinf: pendingExtinf,
                dateLine: pendingDateLine,
                dateMs: pendingDateMs || Date.now()
            });
            pendingDateLine = null;
            pendingDateMs = null;
            pendingExtinf = '#EXTINF:2.000,live';
        }
    }
    return { mapLine: mapLine, targetDur: targetDur, version: version, segments: segs };
};

SegmentRingBuffer.prototype.record = function (channelKey, playlist) {
    if (!channelKey || !playlist) return;
    var parsed = this._extractSegments(playlist);
    if (parsed.segments.length === 0) return;

    var entry = this.byChannel[channelKey];
    if (!entry) {
        entry = { mapLine: parsed.mapLine, targetDur: parsed.targetDur, version: parsed.version, segments: [], seen: {}, seqBase: 1 };
        this.byChannel[channelKey] = entry;
    }
    if (parsed.mapLine) entry.mapLine = parsed.mapLine;
    entry.targetDur = parsed.targetDur;
    entry.version = parsed.version;

    for (var i = 0; i < parsed.segments.length; i++) {
        var s = parsed.segments[i];
        if (!entry.seen[s.uri]) {
            entry.seen[s.uri] = true;
            entry.segments.push(s);
        }
    }
    while (entry.segments.length > MAX_HISTORY_SEGMENTS) {
        var dropped = entry.segments.shift();
        delete entry.seen[dropped.uri];
        entry.seqBase++;
    }
};

SegmentRingBuffer.prototype.buildResumePlaylist = function (channelKey, resumeFromMs) {
    var entry = this.byChannel[channelKey];
    if (!entry || entry.segments.length === 0) return null;

    var startIdx = 0;
    for (var i = 0; i < entry.segments.length; i++) {
        if (entry.segments[i].dateMs >= resumeFromMs - 2500) {
            startIdx = i;
            break;
        }
    }
    var slice = entry.segments.slice(startIdx);
    if (slice.length === 0) slice = entry.segments.slice(-4);

    var out = [
        '#EXTM3U',
        '#EXT-X-VERSION:' + entry.version,
        '#EXT-X-TARGETDURATION:' + entry.targetDur,
        '#EXT-X-MEDIA-SEQUENCE:' + (entry.seqBase + startIdx)
    ];
    if (entry.mapLine) out.push(entry.mapLine);
    for (var j = 0; j < slice.length; j++) {
        if (slice[j].dateLine) out.push(slice[j].dateLine);
        out.push(slice[j].extinf);
        out.push(slice[j].uri);
    }
    return out.join('\n') + '\n';
};

// ---- Local HTTP Proxy Server -------------------------------------------------

function createProxyServer(options) {
    options = options || {};
    var sessions = {};
    var sessionOrder = [];
    var sidCounter = 1;
    var backupResolver = new BackupStreamResolver();
    var timelineNormalizer = new adblock.HlsTimelineNormalizer(32);
    var segmentBuffer = new SegmentRingBuffer();
    var lastGoodVariant = {};
    var diagLog = [];
    var serverPort = 0;

    function logDiag(type, msg) {
        diagLog.push({ t: new Date().toISOString(), type: type, msg: msg });
        if (diagLog.length > 60) diagLog.shift();
    }

    function pruneSessions() {
        while (sessionOrder.length > 12) {
            var oldSid = sessionOrder.shift();
            delete sessions[oldSid];
        }
    }

    function sendJson(res, status, obj) {
        var body = JSON.stringify(obj);
        res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, Client-Id',
            'Cache-Control': 'no-store'
        });
        res.end(body);
    }

    function sendHls(res, status, content) {
        var buf = new Buffer(String(content || ''), 'utf8');
        res.writeHead(status, {
            'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
            'Content-Length': buf.length,
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization, Client-Id',
            'Cache-Control': 'no-store, no-cache, must-revalidate'
        });
        res.end(buf);
    }

    function readBody(req, callback) {
        var chunks = [];
        req.on('data', function (c) { chunks.push(c); });
        req.on('end', function () {
            callback(Buffer.concat(chunks).toString('utf8'));
        });
    }

    function rewriteMasterForLocal(rawMaster, sid, hostBase, audioOnly) {
        var filtered = adblock.HlsMasterParser.forPlayback(rawMaster, audioOnly);
        var lines = filtered.replace(/\r\n/g, '\n').split('\n');
        var session = sessions[sid];
        var urlToIndex = {};
        for (var v = 0; v < session.variants.length; v++) {
            urlToIndex[session.variants[v].url] = v;
        }
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (line.indexOf('#EXT-X-STREAM-INF') === 0 && i + 1 < lines.length) {
                out.push(line);
                var origUrl = lines[i + 1].trim();
                var vIdx = urlToIndex.hasOwnProperty(origUrl) ? urlToIndex[origUrl] : -1;
                if (vIdx >= 0) {
                    out.push(hostBase + '/stream/variant.m3u8?sid=' + encodeURIComponent(sid) + '&v=' + vIdx);
                } else {
                    out.push(origUrl);
                }
                i++;
            } else {
                out.push(line);
            }
        }
        return out.join('\n');
    }

    var server = http.createServer(function (req, res) {
        if (req.method === 'OPTIONS') {
            res.writeHead(204, {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                'Access-Control-Allow-Headers': 'Content-Type, Authorization, Client-Id'
            });
            res.end();
            return;
        }

        var parsed = url.parse(req.url, true);
        var pathname = parsed.pathname;
        var q = parsed.query || {};
        var hostBase = 'http://127.0.0.1:' + serverPort;

        if (pathname === '/health') {
            return sendJson(res, 200, { ok: true, port: serverPort, version: '1.18.0' });
        }

        if (pathname === '/diag') {
            return sendJson(res, 200, { ok: true, events: diagLog });
        }

        // ---- GQL Proxy ----
        if (pathname === '/api/gql' && req.method === 'POST') {
            return readBody(req, function (body) {
                var headers = {
                    'Client-ID': GQL_CLIENT_ID,
                    'Content-Type': 'application/json'
                };
                if (req.headers.authorization) {
                    headers['Authorization'] = req.headers.authorization;
                }
                fetchUrl(GQL_ENDPOINT, {
                    method: 'POST',
                    headers: headers,
                    body: body,
                    timeout: 12000
                }, function (err, up) {
                    if (err) return sendJson(res, 502, { error: err.message });
                    res.writeHead(up.status, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(up.body);
                });
            });
        }

        // ---- Helix Proxy ----
        if (pathname === '/api/helix' && req.method === 'POST') {
            return readBody(req, function (body) {
                var payload;
                try { payload = JSON.parse(body); } catch (e) { return sendJson(res, 400, { error: 'Bad JSON' }); }
                var helixPath = payload.path || '';
                if (helixPath.indexOf('/') !== 0) helixPath = '/' + helixPath;
                var target = HELIX_BASE + helixPath;
                if (payload.query) {
                    target += (target.indexOf('?') === -1 ? '?' : '&') + payload.query;
                }
                var headers = { 'Client-Id': CLIENT_ID };
                if (payload.token) headers['Authorization'] = 'Bearer ' + payload.token;
                fetchUrl(target, { method: 'GET', headers: headers, timeout: 12000 }, function (err, up) {
                    if (err) return sendJson(res, 502, { error: err.message });
                    res.writeHead(up.status, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(up.body);
                });
            });
        }

        // ---- Twitch Device OAuth Proxy ----
        if (pathname === '/api/oauth' && req.method === 'POST') {
            return readBody(req, function (body) {
                var payload;
                try { payload = JSON.parse(body); } catch (e) { return sendJson(res, 400, { error: 'Bad JSON' }); }
                var ep = payload.endpoint || '/device';
                if (ep !== '/device' && ep !== '/token') {
                    return sendJson(res, 400, { error: 'Unsupported oauth endpoint' });
                }
                var form = payload.form || {};
                if (!form.client_id) form.client_id = CLIENT_ID;
                var encoded = querystring.stringify(form);
                fetchUrl(AUTH_BASE + ep, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: encoded,
                    timeout: 12000
                }, function (err, up) {
                    if (err) return sendJson(res, 502, { error: err.message });
                    res.writeHead(up.status, {
                        'Content-Type': 'application/json; charset=utf-8',
                        'Access-Control-Allow-Origin': '*'
                    });
                    res.end(up.body);
                });
            });
        }

        // ---- Emotes Proxy ----
        if (pathname === '/api/emotes' && req.method === 'GET') {
            return loadChannelEmotes(q.channelId || '', q.channelLogin || '', function (map) {
                sendJson(res, 200, { emotes: map });
            });
        }

        // ---- Open Live Stream Session ----
        if (pathname === '/stream/open' && req.method === 'GET') {
            var channel = (q.channel || '').trim().toLowerCase();
            if (!channel) return sendJson(res, 400, { error: 'Missing channel' });
            var adBlockOn = q.adBlock !== '0';
            var lowLatency = q.lowLatency === '1';
            var requestedType = (q.playerType || PRIMARY_PLAYER_TYPE).toLowerCase();

            function finishOpen(master) {
                var sid = 's' + (sidCounter++) + '_' + Date.now();
                sessions[sid] = {
                    sid: sid,
                    channel: channel,
                    rawMaster: master.rawContent,
                    variants: master.variants,
                    adBlock: adBlockOn,
                    lowLatency: lowLatency,
                    adBlockStatus: adBlockOn ? 'UNKNOWN' : 'DISABLED',
                    strategy: 'CLEAN',
                    adSegmentsRemoved: 0,
                    adRemainingSec: null,
                    adEndsAtMs: 0,
                    delaySec: null
                };
                sessionOrder.push(sid);
                pruneSessions();

                var variantList = [];
                for (var i = 0; i < master.variants.length; i++) {
                    var v = master.variants[i];
                    variantList.push({
                        index: i,
                        key: v.key,
                        label: v.label,
                        resolution: v.resolution,
                        frameRate: v.frameRate,
                        bandwidth: v.bandwidth,
                        isAudioOnly: v.isAudioOnly,
                        url: hostBase + '/stream/variant.m3u8?sid=' + encodeURIComponent(sid) + '&v=' + i + '&single=1'
                    });
                }

                sendJson(res, 200, {
                    sid: sid,
                    channel: channel,
                    masterUrl: hostBase + '/stream/master.m3u8?sid=' + encodeURIComponent(sid),
                    variants: variantList,
                    adBlockStatus: sessions[sid].adBlockStatus
                });
            }

            // Fast open: resolve master immediately (no blocking pre-probe loop).
            // Ad blocking happens per-variant with instant backup swap.
            var openStart = Date.now();
            return resolveMasterPlaylist(channel, null, requestedType, 8000, function (err, master) {
                if (err) {
                    logDiag('OPEN_ERR', channel + ' (' + requestedType + ') ' + err.message + ' ' + (Date.now() - openStart) + 'ms');
                    var status = err.statusCode === 404 ? 404 : 502;
                    return sendJson(res, status, { error: err.message });
                }
                logDiag('OPEN_OK', channel + ' (' + requestedType + ') variants=' + master.variants.length + ' ' + (Date.now() - openStart) + 'ms');
                return finishOpen(master);
            });
        }

        // ---- Serve Rewritten Master Playlist ----
        if (pathname === '/stream/master.m3u8' && req.method === 'GET') {
            var sMaster = sessions[q.sid];
            if (!sMaster) return sendJson(res, 404, { error: 'Unknown stream session' });
            var audioOnly = q.audioOnly === '1';
            var body = rewriteMasterForLocal(sMaster.rawMaster, q.sid, hostBase, audioOnly);
            return sendHls(res, 200, body);
        }

        // ---- Serve Ad-Blocked Media Playlist ----
        if (pathname === '/stream/variant.m3u8' && req.method === 'GET') {
            var session = sessions[q.sid];
            if (!session) return sendJson(res, 404, { error: 'Unknown stream session' });
            var vIdx = parseInt(q.v, 10);
            var variant = session.variants[vIdx];
            if (!variant) return sendJson(res, 404, { error: 'Unknown variant' });
            var singleRendition = q.single === '1';
            var resumeFromMs = parseInt(q.resumeFrom, 10);
            if (isNaN(resumeFromMs) || resumeFromMs <= 0) resumeFromMs = 0;
            var bufKey = session.channel + '|' + (variant.resolution || 'audio');

            var holdStartedAt = Date.now();
            var HOLD_POLL_MS = 2000;
            var HOLD_MAX_MS = 10000;
            var clientClosed = false;
            req.on('close', function () { clientClosed = true; });

            function finalize(playlistContent, strategy, status, removedCount) {
                if (clientClosed) return;
                var norm = timelineNormalizer.normalize(variant.url, playlistContent);
                var normSegs = adblock.segmentCount(norm.content);
                if (normSegs === 0 && lastGoodVariant[variant.url] && lastGoodVariant[variant.url].content) {
                    session.adBlockStatus = 'AD_FILTERED';
                    session.strategy = 'HOLD';
                    logDiag('AD_HOLD', session.channel + ' ' + (variant.resolution || 'audio') + ' prevented 0-seg normalized output');
                    return sendHls(res, 200, lastGoodVariant[variant.url].content);
                }
                session.adBlockStatus = status;
                session.strategy = strategy;
                if (removedCount) session.adSegmentsRemoved += removedCount;
                var delay = estimateDelaySeconds(norm.content);
                if (delay !== null) session.delaySec = delay;
                logDiag('VARIANT', session.channel + ' ' + (variant.resolution || 'audio') +
                    ' ' + strategy + ' segs=' + normSegs +
                    ' delay=' + (delay !== null ? delay : '?') + 's ' + (Date.now() - holdStartedAt) + 'ms');

                // Record clean segments into the 90s rolling ring buffer for Aggressive Resume mode
                if (status === 'AD_BLOCKED' || status === 'DISABLED') {
                    segmentBuffer.record(bufKey, norm.content);
                    lastGoodVariant[variant.url] = { content: norm.content, at: Date.now() };
                }

                if (resumeFromMs > 0) {
                    var resumed = segmentBuffer.buildResumePlaylist(bufKey, resumeFromMs);
                    if (resumed) return sendHls(res, 200, resumed);
                }
                sendHls(res, 200, norm.content);
            }

            function fetchAndClean(retryCount) {
                retryCount = retryCount || 0;
                if (clientClosed) return;
                fetchUrl(variant.url, { timeout: 5000 }, function (err, up) {
                    if (clientClosed) return;
                    if (err || up.status < 200 || up.status >= 300) {
                        if (retryCount < 1 && (!up || up.status >= 500)) {
                            return setTimeout(function () { fetchAndClean(retryCount + 1); }, 350);
                        }
                        var cached = lastGoodVariant[variant.url];
                        if (cached && (Date.now() - cached.at) < 12000) {
                            logDiag('VAR_CACHE', session.channel + ' served last-good playlist after upstream hiccup');
                            return sendHls(res, 200, cached.content);
                        }
                        session.adBlockStatus = 'AD_BLOCK_OFF';
                        res.writeHead(up ? up.status : 502);
                        return res.end('Upstream variant error');
                    }
                    var raw = up.body;

                    if (!session.adBlock) {
                        session.adBlockStatus = 'DISABLED';
                        session.delaySec = estimateDelaySeconds(raw);
                        return sendHls(res, 200, raw);
                    }

                    if (!adblock.AdMarkers.containsAds(raw)) {
                        session.adRemainingSec = null;
                        session.adEndsAtMs = 0;
                        var cleanContent = session.lowLatency
                            ? adblock.TwitchPrefetch.liveEdge(raw, singleRendition)
                            : raw;
                        return finalize(cleanContent, 'CLEAN', 'AD_BLOCKED', 0);
                    }

                    // Estimate remaining ad duration from Twitch's HLS DATERANGE / CUE-OUT tags
                    var estRem = adblock.AdMarkers.estimateAdRemainingSec(raw);
                    if (estRem !== null && estRem > 0) {
                        session.adRemainingSec = estRem;
                        session.adEndsAtMs = Date.now() + estRem * 1000;
                    } else if (session.adEndsAtMs > Date.now()) {
                        session.adRemainingSec = Math.max(1, Math.ceil((session.adEndsAtMs - Date.now()) / 1000));
                    }

                    // Ad detected! Strategy 1: VAFT backup player-type swap
                    backupResolver.resolveAdFree(
                        session.channel,
                        variant.resolution,
                        variant.frameRate,
                        function (bErr, backup) {
                            if (clientClosed) return;
                            if (!bErr && backup && backup.mediaPlaylist) {
                                var swapped = session.lowLatency
                                    ? adblock.TwitchPrefetch.liveEdge(backup.mediaPlaylist, singleRendition)
                                    : backup.mediaPlaylist;
                                return finalize(swapped, 'BACKUP:' + backup.playerType, 'AD_BLOCKED', 0);
                            }
                            // Strategy 2: Audio-only fallback so the streamer's live voice keeps playing
                            // uninterrupted during long midroll ads when all video backups carry ads.
                            var audioVariant = null;
                            for (var av = 0; av < session.variants.length; av++) {
                                if (session.variants[av].isAudioOnly) { audioVariant = session.variants[av]; break; }
                            }
                            function fallbackStrip() {
                                try {
                                    var filtered = adblock.ManifestRewriter.filterPlaylist(raw);
                                    var stripped = adblock.TwitchPrefetch.strip(filtered.content);
                                    var st = filtered.containedAds ? 'AD_FILTERED' : 'AD_BLOCKED';
                                    if (adblock.segmentCount(stripped) === 0) {
                                        // NEVER return a 0-segment playlist to LG webOS <video> — it permanently
                                        // kills the webOS HLS poller. Instead, per HLS RFC 8216 §6.3.4, return the
                                        // last clean playlist unchanged after a short 2s pace so <video> stays alive
                                        // and keeps polling until post-ad segments appear!
                                        session.adBlockStatus = 'AD_FILTERED';
                                        session.strategy = 'HOLD';
                                        var lastClean = lastGoodVariant[variant.url];
                                        if (lastClean && lastClean.content) {
                                            return setTimeout(function () {
                                                if (clientClosed) return;
                                                logDiag('AD_HOLD', session.channel + ' ' + (variant.resolution || 'audio') + ' holding last clean playlist');
                                                sendHls(res, 200, lastClean.content);
                                            }, HOLD_POLL_MS);
                                        }
                                        if ((Date.now() - holdStartedAt) < HOLD_MAX_MS) {
                                            setTimeout(function () { fetchAndClean(0); }, HOLD_POLL_MS);
                                            return;
                                        }
                                        // Preroll still 0 segments after 10s: return 503 instead of poisoned 0-seg M3U8
                                        logDiag('AD_HOLD_TIMEOUT', session.channel + ' preroll 0 segments after ' + (Date.now() - holdStartedAt) + 'ms');
                                        res.writeHead(503, { 'Retry-After': '2', 'Access-Control-Allow-Origin': '*' });
                                        return res.end('Ad preroll still active');
                                    }
                                    return finalize(stripped, 'STRIP', st, filtered.adSegmentsRemoved);
                                } catch (stripErr) {
                                    return finalize(adblock.TwitchPrefetch.strip(raw), 'FAILED', 'AD_BLOCK_OFF', 0);
                                }
                            }

                            if (audioVariant && !variant.isAudioOnly) {
                                return fetchUrl(audioVariant.url, { timeout: 3000 }, function (aErr, aRes) {
                                    if (!aErr && aRes && aRes.status >= 200 && aRes.status < 300 &&
                                        aRes.body && aRes.body.trim().indexOf('#EXTM3U') === 0 &&
                                        !adblock.AdMarkers.containsAds(aRes.body)) {
                                        return finalize(aRes.body, 'AUDIO_FALLBACK', 'AD_BLOCKED', 0);
                                    }
                                    fallbackStrip();
                                });
                            }
                            return fallbackStrip();
                        }
                    );
                });
            }

            return fetchAndClean();
        }

        // ---- Stream Status (for ad-block pill & live delay) ----
        if (pathname === '/stream/status' && req.method === 'GET') {
            var stSession = sessions[q.sid];
            if (!stSession) return sendJson(res, 404, { error: 'Unknown stream session' });
            var liveRem = null;
            if (stSession.strategy === 'HOLD' || stSession.strategy === 'STRIP') {
                if (stSession.adEndsAtMs > Date.now()) {
                    liveRem = Math.max(1, Math.ceil((stSession.adEndsAtMs - Date.now()) / 1000));
                } else {
                    liveRem = stSession.adRemainingSec;
                }
            }
            return sendJson(res, 200, {
                adBlockStatus: stSession.adBlockStatus,
                strategy: stSession.strategy,
                delaySec: stSession.delaySec,
                adSegmentsRemoved: stSession.adSegmentsRemoved,
                adRemainingSec: liveRem
            });
        }

        // ---- Open VOD ----
        if (pathname === '/vod/open' && req.method === 'GET') {
            var vodId = (q.vodId || '').replace(/[^0-9]/g, '');
            if (!vodId) return sendJson(res, 400, { error: 'Missing vodId' });
            return fetchPlaybackToken({
                isLive: false,
                isVod: true,
                vodID: vodId,
                playerType: 'site',
                oauthToken: q.token || null,
                timeout: 10000
            }, function (err, tok) {
                if (err) return sendJson(res, 502, { error: err.message });
                var vodMasterUrl = buildVodMasterUrl(vodId, tok);
                fetchUrl(vodMasterUrl, { timeout: 10000 }, function (uErr, uRes) {
                    if (uErr || uRes.status < 200 || uRes.status >= 300) {
                        return sendJson(res, 502, { error: 'VOD playlist unavailable' });
                    }
                    var variants = adblock.HlsMasterParser.parseVariants(uRes.body);
                    sendJson(res, 200, {
                        vodId: vodId,
                        masterUrl: vodMasterUrl,
                        variants: variants
                    });
                });
            });
        }

        sendJson(res, 404, { error: 'Not found' });
    });

    return {
        start: function (preferredPort, callback) {
            var portToTry = typeof preferredPort === 'number' ? preferredPort : 19847;
            server.once('error', function (err) {
                if (err.code === 'EADDRINUSE' && portToTry !== 0) {
                    server.listen(0, '127.0.0.1', function () {
                        serverPort = server.address().port;
                        if (callback) callback(null, serverPort);
                    });
                } else {
                    if (callback) callback(err);
                }
            });
            server.listen(portToTry, '127.0.0.1', function () {
                serverPort = server.address().port;
                if (callback) callback(null, serverPort);
            });
        },
        stop: function (callback) {
            server.close(callback);
        },
        getPort: function () {
            return serverPort;
        }
    };
}

module.exports = {
    createProxyServer: createProxyServer
};
