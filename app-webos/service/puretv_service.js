'use strict';

/**
 * PureTV LG webOS JS Service entrypoint.
 *
 * On LG webOS TVs, `webos-service` is provided by the OS runtime.
 * The web app subscribes to `luna://com.puretv.twitch.webos.service/start`
 * with `{ subscribe: true }`, which starts the local ad-blocking HTTP proxy
 * on 127.0.0.1 and keeps the service alive until the app closes.
 *
 * Locally on macOS/Linux (for development/testing), run:
 *   node puretv_service.js
 * to start the exact same local proxy on http://127.0.0.1:19847.
 */

var proxyMod = require('./proxy-server');
var proxy = proxyMod.createProxyServer();
var startedPort = 0;
var starting = false;
var waiters = [];

function ensureStarted(callback) {
    if (startedPort > 0) return callback(null, startedPort);
    waiters.push(callback);
    if (starting) return;
    starting = true;
    proxy.start(19847, function (err, port) {
        starting = false;
        if (!err) startedPort = port;
        var list = waiters.slice();
        waiters = [];
        for (var i = 0; i < list.length; i++) {
            list[i](err, port);
        }
    });
}

var Service = null;
try {
    Service = require('webos-service');
} catch (e) {
    Service = null;
}

if (Service) {
    var service = new Service('com.puretv.twitch.webos.service');
    var subscriptions = {};
    var keepAliveTimer = null;

    function startKeepAlive() {
        if (keepAliveTimer) return;
        keepAliveTimer = setInterval(function () {
            var keys = Object.keys(subscriptions);
            if (keys.length === 0) {
                clearInterval(keepAliveTimer);
                keepAliveTimer = null;
                return;
            }
            for (var i = 0; i < keys.length; i++) {
                try {
                    subscriptions[keys[i]].respond({
                        returnValue: true,
                        port: startedPort,
                        heartbeat: true
                    });
                } catch (e) {
                    delete subscriptions[keys[i]];
                }
            }
        }, 25000);
    }

    var startMethod = service.register('start');
    startMethod.on('request', function (message) {
        ensureStarted(function (err, port) {
            if (err) {
                message.respond({ returnValue: false, errorText: err.message });
                return;
            }
            if (message.isSubscription) {
                subscriptions[message.uniqueToken] = message;
                startKeepAlive();
            }
            message.respond({
                returnValue: true,
                port: port,
                version: '1.18.0'
            });
        });
    });

    startMethod.on('cancel', function (message) {
        delete subscriptions[message.uniqueToken];
    });

    service.register('ping', function (message) {
        ensureStarted(function (err, port) {
            message.respond({
                returnValue: !err,
                port: port || 0
            });
        });
    });
} else {
    // Standalone mode for local dev / browser preview on macOS/Linux/Windows
    ensureStarted(function (err, port) {
        if (err) {
            console.error('PureTV proxy failed to start:', err);
            process.exit(1);
        }
        console.log('PureTV webOS proxy listening on http://127.0.0.1:' + port);
    });
}
