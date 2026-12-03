/* PureTV LG webOS Luna Service Bridge (ES5 compatible for webOS 3.5 - 25)
 *
 * On a cold start webOS launches the JS service lazily, and it can take
 * several seconds before its HTTP proxy is listening. The app must not
 * load any screen until the proxy actually answers /health, otherwise the
 * first requests fail with "Network error".
 */
(function (global) {
    'use strict';

    var SERVICE_URI = 'luna://com.puretv.twitch.webos.service/start';
    var DEFAULT_LOCAL_URL = 'http://127.0.0.1:19847';
    var POLL_INTERVAL_MS = 400;
    var MAX_WAIT_MS = 30000;

    var baseUrl = DEFAULT_LOCAL_URL;
    var readyCallbacks = [];
    var isReady = false;
    var bridgeHandle = null;
    var startedAt = 0;
    var pollTimer = null;

    function notifyReady(err) {
        if (isReady) return;
        isReady = true;
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
        var list = readyCallbacks.slice();
        readyCallbacks = [];
        for (var i = 0; i < list.length; i++) {
            try { list[i](err, baseUrl); } catch (e) {}
        }
    }

    function probe(url, callback) {
        var xhr = new XMLHttpRequest();
        var finished = false;
        function done(ok) {
            if (finished) return;
            finished = true;
            callback(ok);
        }
        try {
            xhr.open('GET', url + '/health?_=' + Date.now(), true);
            xhr.timeout = 1500;
            xhr.onreadystatechange = function () {
                if (xhr.readyState === 4) done(xhr.status === 200);
            };
            xhr.onerror = function () { done(false); };
            xhr.ontimeout = function () { done(false); };
            xhr.send();
        } catch (e) {
            done(false);
        }
    }

    function pollUntilHealthy() {
        if (isReady) return;
        probe(baseUrl, function (ok) {
            if (isReady) return;
            if (ok) {
                notifyReady(null);
            } else if (Date.now() - startedAt > MAX_WAIT_MS) {
                notifyReady(new Error('Local proxy service did not respond'));
            } else {
                pollTimer = setTimeout(pollUntilHealthy, POLL_INTERVAL_MS);
            }
        });
    }

    function callLunaStart() {
        if (typeof global.PalmServiceBridge !== 'function') return;
        try {
            bridgeHandle = new global.PalmServiceBridge();
            bridgeHandle.onservicecallback = function (msg) {
                var res;
                try { res = JSON.parse(msg); } catch (e) { return; }
                if (res && res.returnValue && res.port) {
                    baseUrl = 'http://127.0.0.1:' + res.port;
                    // The service only answers after its server is listening,
                    // but confirm with a real request before declaring ready.
                    if (!isReady) {
                        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
                        pollUntilHealthy();
                    }
                }
            };
            bridgeHandle.call(SERVICE_URI, JSON.stringify({ subscribe: true }));
        } catch (e) {}
    }

    function start() {
        startedAt = Date.now();
        callLunaStart();
        pollUntilHealthy();
    }

    global.PureTvBridge = {
        init: function (callback) {
            if (isReady) {
                callback(null, baseUrl);
                return;
            }
            readyCallbacks.push(callback);
            if (readyCallbacks.length === 1 && !startedAt) start();
        },
        getBaseUrl: function () {
            return baseUrl;
        },
        exitApp: function () {
            if (typeof global.webOS !== 'undefined' && global.webOS.platformBack) {
                global.webOS.platformBack();
            } else if (typeof global.close === 'function') {
                global.close();
            }
        }
    };
})(window);
