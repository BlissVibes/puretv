/* PureTV 10-foot Spatial Navigation & LG Remote Handler (ES5 compatible) */
(function (global) {
    'use strict';

    var KEYS = {
        LEFT: 37,
        UP: 38,
        RIGHT: 39,
        DOWN: 40,
        ENTER: 13,
        BACK_WEBOS: 461,
        BACKSPACE: 8,
        ESCAPE: 27,
        PLAY: 415,
        PAUSE: 19,
        PLAY_PAUSE: 179,
        STOP: 413,
        FF: 417,
        RW: 412,
        RED: 403,
        GREEN: 404,
        YELLOW: 405,
        BLUE: 406,
        CH_UP: 33,
        CH_DOWN: 34
    };

    var currentFocus = null;
    var activeScope = null;
    var customKeyHandler = null;

    function isVisible(el) {
        if (!el || !el.offsetParent) return false;
        var rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    function getFocusables(scopeEl) {
        var root = scopeEl || document;
        var list = root.querySelectorAll('.focusable');
        var visible = [];
        for (var i = 0; i < list.length; i++) {
            if (isVisible(list[i])) visible.push(list[i]);
        }
        return visible;
    }

    function setFocus(el) {
        if (!el) return;
        if (activeScope && !activeScope.contains(el)) return;
        if (currentFocus && currentFocus !== el) {
            currentFocus.classList.remove('focused');
        }
        currentFocus = el;
        currentFocus.classList.add('focused');
        try {
            currentFocus.focus();
        } catch (e) {}
        ensureInView(currentFocus);
    }

    function ensureInView(el) {
        var scroller = document.getElementById('main-content');
        if (!scroller || !scroller.contains(el)) return;
        var sRect = scroller.getBoundingClientRect();
        var eRect = el.getBoundingClientRect();
        var pad = 60;
        if (eRect.top < sRect.top + pad) {
            scroller.scrollTop -= (sRect.top + pad - eRect.top);
        } else if (eRect.bottom > sRect.bottom - pad) {
            scroller.scrollTop += (eRect.bottom - (sRect.bottom - pad));
        }
    }

    function moveDirection(dir) {
        var candidates = getFocusables(activeScope);
        if (candidates.length === 0) return false;

        if (!currentFocus || !isVisible(currentFocus) || (activeScope && !activeScope.contains(currentFocus))) {
            setFocus(candidates[0]);
            return true;
        }

        var cur = currentFocus.getBoundingClientRect();
        var cx = cur.left + cur.width / 2;
        var cy = cur.top + cur.height / 2;

        var best = null;
        var bestScore = Infinity;

        for (var i = 0; i < candidates.length; i++) {
            var el = candidates[i];
            if (el === currentFocus) continue;
            var r = el.getBoundingClientRect();
            var tx = r.left + r.width / 2;
            var ty = r.top + r.height / 2;
            var dx = tx - cx;
            var dy = ty - cy;

            var primary = 0;
            var secondary = 0;
            if (dir === 'left') {
                if (dx >= -4) continue;
                primary = -dx;
                secondary = Math.abs(dy);
            } else if (dir === 'right') {
                if (dx <= 4) continue;
                primary = dx;
                secondary = Math.abs(dy);
            } else if (dir === 'up') {
                if (dy >= -4) continue;
                primary = -dy;
                secondary = Math.abs(dx);
            } else if (dir === 'down') {
                if (dy <= 4) continue;
                primary = dy;
                secondary = Math.abs(dx);
            }

            // Favor aligned items strongly over diagonal jumps
            var score = primary + secondary * 2.6;
            if (score < bestScore) {
                bestScore = score;
                best = el;
            }
        }

        if (best) {
            setFocus(best);
            return true;
        }
        return false;
    }

    function onKeyDown(e) {
        var code = e.keyCode || e.which;

        // Let text input handle typing except Up/Down/Escape/Back
        var tag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
        var isInput = (tag === 'input' || tag === 'textarea');
        if (isInput && code !== KEYS.UP && code !== KEYS.DOWN && code !== KEYS.ESCAPE && code !== KEYS.BACK_WEBOS && code !== KEYS.ENTER) {
            return;
        }

        if (customKeyHandler && customKeyHandler(code, e) === true) {
            e.preventDefault();
            return;
        }

        if (code === KEYS.LEFT) {
            e.preventDefault();
            moveDirection('left');
        } else if (code === KEYS.RIGHT) {
            e.preventDefault();
            moveDirection('right');
        } else if (code === KEYS.UP) {
            e.preventDefault();
            moveDirection('up');
        } else if (code === KEYS.DOWN) {
            e.preventDefault();
            moveDirection('down');
        } else if (code === KEYS.ENTER) {
            if (isInput) return;
            e.preventDefault();
            if (currentFocus &&
                (!activeScope || activeScope.contains(currentFocus)) &&
                isVisible(currentFocus) &&
                typeof currentFocus.click === 'function') {
                currentFocus.click();
            }
        } else if (code === KEYS.BACK_WEBOS || code === KEYS.ESCAPE || (code === KEYS.BACKSPACE && !isInput)) {
            e.preventDefault();
            if (global.PureTvApp && global.PureTvApp.handleBack) {
                global.PureTvApp.handleBack();
            }
        }
    }

    // LG Magic Remote pointer hover updates focus cleanly
    function onMouseOver(e) {
        var target = e.target;
        while (target && target !== document) {
            if (target.classList && target.classList.contains('focusable')) {
                if (!activeScope || activeScope.contains(target)) {
                    setFocus(target);
                }
                return;
            }
            target = target.parentNode;
        }
    }

    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mouseover', onMouseOver, false);

    global.PureTvNav = {
        KEYS: KEYS,
        focus: setFocus,
        getCurrent: function () { return currentFocus; },
        setScope: function (scopeEl) { activeScope = scopeEl || null; },
        setKeyHandler: function (fn) { customKeyHandler = fn || null; },
        focusFirst: function (scopeEl) {
            var list = getFocusables(scopeEl || activeScope);
            if (list.length > 0) setFocus(list[0]);
        },
        move: moveDirection
    };
})(window);
