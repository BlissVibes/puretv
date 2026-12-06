/* PureTV Twitch API Client for LG webOS (routes through local webOS JS Service) */
(function (global) {
    'use strict';

    var CLIENT_ID = '0d3t2yyq8nxwbspxvxms81jcgq46l0';
    var SCOPES = 'user:read:follows chat:read chat:edit';

    var STREAM_FIELDS =
        'id title viewersCount createdAt type previewImageURL(width: 440, height: 248) ' +
        'broadcaster { id login displayName broadcastSettings { language } } ' +
        'game { id name displayName }';

    var QUERIES = {
        TOP_STREAMS: 'query($first: Int) { streams(first: $first, options: {sort: VIEWER_COUNT}) { edges { node { ' + STREAM_FIELDS + ' } } } }',
        TOP_GAMES: 'query($first: Int) { games(first: $first, options: {sort: VIEWER_COUNT}) { edges { node { id name displayName boxArtURL(width: 240, height: 320) viewersCount } } } }',
        GAME_STREAMS: 'query($id: ID!, $first: Int) { game(id: $id) { streams(first: $first, options: {sort: VIEWER_COUNT}) { edges { node { ' + STREAM_FIELDS + ' } } } } }',
        SEARCH_CHANNELS: 'query($query: String!, $limit: Int) { searchFor(userQuery: $query, platform: "web", target: {index: CHANNEL, limit: $limit}) { channels { edges { item { ... on User { id login displayName profileImageURL(width: 300) broadcastSettings { title game { name displayName } } stream { id title viewersCount previewImageURL(width: 440, height: 248) game { name displayName } } } } } } } }',
        SEARCH_GAMES: 'query($query: String!, $limit: Int) { searchFor(userQuery: $query, platform: "web", target: {index: GAME, limit: $limit}) { games { edges { item { ... on Game { id name displayName boxArtURL(width: 240, height: 320) viewersCount } } } } } }',
        USER: 'query($login: String!) { user(login: $login) { id login displayName description profileImageURL(width: 300) followers { totalCount } stream { ' + STREAM_FIELDS + ' } } }',
        VIDEOS: 'query($id: ID!, $first: Int) { user(id: $id) { videos(first: $first, type: ARCHIVE, sort: TIME) { edges { node { id title lengthSeconds createdAt viewCount previewThumbnailURL(width: 440, height: 248) owner { id login displayName } } } } } }',
        USERS_LIVE: 'query($logins: [String!]) { users(logins: $logins) { stream { ' + STREAM_FIELDS + ' } } }'
    };

    function baseUrl() {
        return global.PureTvBridge.getBaseUrl();
    }

    function xhrJson(method, url, bodyObj, callback, attempt) {
        attempt = attempt || 0;
        var xhr = new XMLHttpRequest();
        xhr.open(method, url, true);
        xhr.timeout = 14000;
        if (bodyObj !== null && bodyObj !== undefined) {
            xhr.setRequestHeader('Content-Type', 'application/json');
        }
        // A dropped connection (status 0) right after launch or a Wi-Fi blip
        // is retried a few times before it is reported as an error.
        function retryOr(err) {
            if (attempt < 3) {
                setTimeout(function () {
                    xhrJson(method, url, bodyObj, callback, attempt + 1);
                }, 600 * (attempt + 1));
            } else {
                callback(err);
            }
        }
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4) return;
            if (xhr.status === 0) return; // handled by onerror / ontimeout
            if (xhr.status < 200 || xhr.status >= 300) {
                if (xhr.status >= 502 && xhr.status <= 504) {
                    return retryOr(new Error('HTTP ' + xhr.status + ': ' + (xhr.responseText || '').substring(0, 120)));
                }
                return callback(new Error('HTTP ' + xhr.status + ': ' + (xhr.responseText || '').substring(0, 120)));
            }
            var data;
            try {
                data = JSON.parse(xhr.responseText);
            } catch (e) {
                return callback(new Error('Invalid JSON response'));
            }
            callback(null, data);
        };
        xhr.onerror = function () { retryOr(new Error('Network error')); };
        xhr.ontimeout = function () { retryOr(new Error('Request timed out')); };
        xhr.send(bodyObj !== null && bodyObj !== undefined ? JSON.stringify(bodyObj) : null);
    }

    function gql(query, variables, callback) {
        xhrJson('POST', baseUrl() + '/api/gql', { query: query, variables: variables || {} }, function (err, res) {
            if (err) return callback(err);
            if (res.errors && res.errors.length > 0 && !res.data) {
                return callback(new Error(res.errors[0].message || 'Twitch GQL error'));
            }
            callback(null, res.data || {});
        });
    }

    function helix(path, query, token, callback) {
        xhrJson('POST', baseUrl() + '/api/helix', { path: path, query: query || '', token: token || '' }, callback);
    }

    function mapGqlStream(node) {
        if (!node || !node.broadcaster || !node.broadcaster.login) return null;
        return {
            id: node.id || '',
            userId: node.broadcaster.id || '',
            userLogin: node.broadcaster.login,
            userName: node.broadcaster.displayName || node.broadcaster.login,
            title: node.title || '',
            viewerCount: node.viewersCount || 0,
            gameId: (node.game && node.game.id) || '',
            gameName: (node.game && (node.game.displayName || node.game.name)) || '',
            thumbnailUrl: node.previewImageURL || ''
        };
    }

    function mapHelixStream(s) {
        return {
            id: s.id || '',
            userId: s.user_id || '',
            userLogin: s.user_login || '',
            userName: s.user_name || s.user_login || '',
            title: s.title || '',
            viewerCount: s.viewer_count || 0,
            gameId: s.game_id || '',
            gameName: s.game_name || '',
            thumbnailUrl: (s.thumbnail_url || '').replace('{width}', '440').replace('{height}', '248')
        };
    }

    global.PureTvApi = {
        CLIENT_ID: CLIENT_ID,
        SCOPES: SCOPES,

        getTopStreams: function (first, callback) {
            gql(QUERIES.TOP_STREAMS, { first: Math.min(first || 24, 30) }, function (err, data) {
                if (err) return callback(err);
                var edges = (data.streams && data.streams.edges) || [];
                var out = [];
                for (var i = 0; i < edges.length; i++) {
                    var item = mapGqlStream(edges[i] && edges[i].node);
                    if (item) out.push(item);
                }
                callback(null, out);
            });
        },

        getLiveForLogins: function (logins, callback) {
            if (!logins || logins.length === 0) return callback(null, []);
            gql(QUERIES.USERS_LIVE, { logins: logins }, function (err, data) {
                if (err) return callback(err);
                var users = (data && data.users) || [];
                var out = [];
                for (var i = 0; i < users.length; i++) {
                    var item = users[i] && users[i].stream && users[i].stream.type !== 'rerun'
                        ? mapGqlStream(users[i].stream) : null;
                    if (item) out.push(item);
                }
                out.sort(function (a, b) { return b.viewerCount - a.viewerCount; });
                callback(null, out);
            });
        },

        getTopGames: function (first, callback) {
            gql(QUERIES.TOP_GAMES, { first: first || 24 }, function (err, data) {
                if (err) return callback(err);
                var edges = (data.games && data.games.edges) || [];
                var out = [];
                for (var i = 0; i < edges.length; i++) {
                    var g = edges[i] && edges[i].node;
                    if (g && g.id) {
                        out.push({
                            id: g.id,
                            name: g.displayName || g.name || '',
                            boxArtUrl: g.boxArtURL || '',
                            viewersCount: g.viewersCount || 0
                        });
                    }
                }
                callback(null, out);
            });
        },

        getGameStreams: function (gameId, first, callback) {
            gql(QUERIES.GAME_STREAMS, { id: gameId, first: first || 24 }, function (err, data) {
                if (err) return callback(err);
                var edges = (data.game && data.game.streams && data.game.streams.edges) || [];
                var out = [];
                for (var i = 0; i < edges.length; i++) {
                    var item = mapGqlStream(edges[i] && edges[i].node);
                    if (item) out.push(item);
                }
                callback(null, out);
            });
        },

        search: function (queryText, callback) {
            var res = { channels: [], games: [] };
            var pending = 2;
            var firstErr = null;
            function done() {
                pending--;
                if (pending === 0) callback(firstErr, res);
            }
            gql(QUERIES.SEARCH_CHANNELS, { query: queryText, limit: 16 }, function (err, data) {
                if (err && !firstErr) firstErr = err;
                var edges = (data && data.searchFor && data.searchFor.channels && data.searchFor.channels.edges) || [];
                for (var i = 0; i < edges.length; i++) {
                    var u = edges[i] && edges[i].item;
                    if (!u || !u.login) continue;
                    res.channels.push({
                        id: u.id || '',
                        userLogin: u.login,
                        userName: u.displayName || u.login,
                        avatar: u.profileImageURL || '',
                        isLive: !!u.stream,
                        title: (u.stream && u.stream.title) || (u.broadcastSettings && u.broadcastSettings.title) || '',
                        viewerCount: (u.stream && u.stream.viewersCount) || 0,
                        gameName: (u.stream && u.stream.game && (u.stream.game.displayName || u.stream.game.name)) ||
                            (u.broadcastSettings && u.broadcastSettings.game && (u.broadcastSettings.game.displayName || u.broadcastSettings.game.name)) || '',
                        thumbnailUrl: (u.stream && u.stream.previewImageURL) || u.profileImageURL || ''
                    });
                }
                done();
            });
            gql(QUERIES.SEARCH_GAMES, { query: queryText, limit: 12 }, function (err, data) {
                if (err && !firstErr) firstErr = err;
                var edges = (data && data.searchFor && data.searchFor.games && data.searchFor.games.edges) || [];
                for (var i = 0; i < edges.length; i++) {
                    var g = edges[i] && edges[i].item;
                    if (g && g.id) {
                        res.games.push({
                            id: g.id,
                            name: g.displayName || g.name || '',
                            boxArtUrl: g.boxArtURL || '',
                            viewersCount: g.viewersCount || 0
                        });
                    }
                }
                done();
            });
        },

        getChannel: function (login, callback) {
            gql(QUERIES.USER, { login: login.toLowerCase() }, function (err, data) {
                if (err) return callback(err);
                var u = data.user;
                if (!u) return callback(new Error('Channel not found'));
                callback(null, {
                    id: u.id || '',
                    login: u.login || login,
                    displayName: u.displayName || login,
                    description: u.description || '',
                    avatar: u.profileImageURL || '',
                    followers: (u.followers && u.followers.totalCount) || 0,
                    liveStream: mapGqlStream(u.stream)
                });
            });
        },

        getChannelVideos: function (userId, first, callback) {
            gql(QUERIES.VIDEOS, { id: userId, first: first || 16 }, function (err, data) {
                if (err) return callback(err);
                var edges = (data.user && data.user.videos && data.user.videos.edges) || [];
                var out = [];
                for (var i = 0; i < edges.length; i++) {
                    var v = edges[i] && edges[i].node;
                    if (!v || !v.id) continue;
                    out.push({
                        id: v.id,
                        title: v.title || '',
                        lengthSeconds: v.lengthSeconds || 0,
                        viewCount: v.viewCount || 0,
                        thumbnailUrl: v.previewThumbnailURL || '',
                        userLogin: (v.owner && v.owner.login) || '',
                        userName: (v.owner && v.owner.displayName) || ''
                    });
                }
                callback(null, out);
            });
        },

        getCurrentUser: function (token, callback) {
            helix('/users', '', token, function (err, res) {
                if (err) return callback(err);
                var u = res && res.data && res.data[0];
                if (!u) return callback(new Error('Could not load Twitch user'));
                callback(null, {
                    id: u.id,
                    login: u.login,
                    displayName: u.display_name || u.login,
                    avatar: u.profile_image_url || ''
                });
            });
        },

        getFollowedLiveStreams: function (userId, token, callback) {
            helix('/streams/followed', 'user_id=' + encodeURIComponent(userId) + '&first=100', token, function (err, res) {
                if (err) return callback(err);
                var list = (res && res.data) || [];
                var out = [];
                for (var i = 0; i < list.length; i++) out.push(mapHelixStream(list[i]));
                callback(null, out);
            });
        },

        requestDeviceCode: function (callback) {
            xhrJson('POST', baseUrl() + '/api/oauth', {
                endpoint: '/device',
                form: { client_id: CLIENT_ID, scopes: SCOPES }
            }, callback);
        },

        pollDeviceToken: function (deviceCode, callback) {
            xhrJson('POST', baseUrl() + '/api/oauth', {
                endpoint: '/token',
                form: {
                    client_id: CLIENT_ID,
                    device_code: deviceCode,
                    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    scopes: SCOPES
                }
            }, callback);
        },

        openLiveStream: function (opts, callback) {
            var qs = 'channel=' + encodeURIComponent(opts.channel) +
                '&adBlock=' + (opts.adBlock === false ? '0' : '1') +
                '&lowLatency=' + (opts.lowLatency ? '1' : '0');
            if (opts.playerType) qs += '&playerType=' + encodeURIComponent(opts.playerType);
            if (opts.token) qs += '&token=' + encodeURIComponent(opts.token);
            xhrJson('GET', baseUrl() + '/stream/open?' + qs, null, callback);
        },

        getStreamStatus: function (sid, callback) {
            xhrJson('GET', baseUrl() + '/stream/status?sid=' + encodeURIComponent(sid), null, callback);
        },

        openVod: function (vodId, token, callback) {
            var qs = 'vodId=' + encodeURIComponent(vodId);
            if (token) qs += '&token=' + encodeURIComponent(token);
            xhrJson('GET', baseUrl() + '/vod/open?' + qs, null, callback);
        },

        getEmotes: function (channelId, channelLogin, callback) {
            var qs = 'channelId=' + encodeURIComponent(channelId || '') +
                '&channelLogin=' + encodeURIComponent(channelLogin || '');
            xhrJson('GET', baseUrl() + '/api/emotes?' + qs, null, function (err, data) {
                callback(null, (data && data.emotes) || {});
            });
        }
    };
})(window);
