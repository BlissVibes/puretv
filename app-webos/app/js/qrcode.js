/* Minimal zero-dependency ES5 QR Code generator for TV activation URLs.
 * Supports byte mode (versions 1..6, EC level L) — plenty for twitch.tv/activate.
 */
(function (global) {
    'use strict';

    var EXP_TABLE = new Array(256);
    var LOG_TABLE = new Array(256);
    for (var i = 0; i < 8; i++) EXP_TABLE[i] = 1 << i;
    for (var j = 8; j < 256; j++) {
        EXP_TABLE[j] = EXP_TABLE[j - 4] ^ EXP_TABLE[j - 5] ^ EXP_TABLE[j - 6] ^ EXP_TABLE[j - 8];
    }
    for (var k = 0; k < 255; k++) LOG_TABLE[EXP_TABLE[k]] = k;

    function glog(n) { return LOG_TABLE[n]; }
    function gexp(n) {
        while (n < 0) n += 255;
        while (n >= 256) n -= 255;
        return EXP_TABLE[n];
    }

    function polyMul(a, b) {
        var out = new Array(a.length + b.length - 1);
        for (var i = 0; i < out.length; i++) out[i] = 0;
        for (var i2 = 0; i2 < a.length; i2++) {
            for (var j2 = 0; j2 < b.length; j2++) {
                out[i2 + j2] ^= gexp(glog(a[i2]) + glog(b[j2]));
            }
        }
        return out;
    }

    function polyMod(a, b) {
        var res = a.slice();
        while (res.length >= b.length) {
            if (res[0] === 0) {
                res.shift();
                continue;
            }
            var ratio = glog(res[0]) - glog(b[0]);
            for (var i = 0; i < b.length; i++) {
                res[i] ^= gexp(glog(b[i]) + ratio);
            }
            res.shift();
        }
        return res;
    }

    function getErrorCorrectPoly(ecLen) {
        var a = [1];
        for (var i = 0; i < ecLen; i++) {
            a = polyMul(a, [1, gexp(i)]);
        }
        return a;
    }

    // Version specs for EC Level L: [totalDataBytes, ecBytesPerBlock, alignCenters]
    var VERSIONS = {
        1: { data: 19, ec: 7, align: [] },
        2: { data: 34, ec: 10, align: [6, 18] },
        3: { data: 55, ec: 15, align: [6, 22] },
        4: { data: 80, ec: 20, align: [6, 26] },
        5: { data: 108, ec: 26, align: [6, 30] }
    };

    function getBchTypeInfo(data) {
        var d = data << 10;
        var g = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
        while (bitLen(d) - bitLen(g) >= 0) {
            d ^= (g << (bitLen(d) - bitLen(g)));
        }
        return ((data << 10) | d) ^ ((1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1));
    }

    function bitLen(data) {
        var n = 0;
        while (data !== 0) { n++; data >>>= 1; }
        return n;
    }

    function generateMatrix(text) {
        var bytes = [];
        for (var i = 0; i < text.length; i++) {
            bytes.push(text.charCodeAt(i) & 0xFF);
        }

        var ver = 2;
        for (var v = 1; v <= 5; v++) {
            if (bytes.length + 2 <= VERSIONS[v].data) { ver = v; break; }
        }
        var spec = VERSIONS[ver];
        var size = ver * 4 + 17;

        // Build bit buffer (byte mode = 0100)
        var bits = [];
        function putBits(num, len) {
            for (var b = len - 1; b >= 0; b--) {
                bits.push((num >>> b) & 1);
            }
        }
        putBits(4, 4);
        putBits(bytes.length, 8);
        for (var bi = 0; bi < bytes.length; bi++) putBits(bytes[bi], 8);
        var maxBits = spec.data * 8;
        for (var t = 0; t < 4 && bits.length < maxBits; t++) bits.push(0);
        while (bits.length % 8 !== 0) bits.push(0);
        var padBytes = [0xEC, 0x11];
        var padIdx = 0;
        while (bits.length < maxBits) {
            putBits(padBytes[padIdx % 2], 8);
            padIdx++;
        }

        var dataBytes = [];
        for (var di = 0; di < bits.length; di += 8) {
            var val = 0;
            for (var k = 0; k < 8; k++) val = (val << 1) | bits[di + k];
            dataBytes.push(val);
        }

        var rsPoly = getErrorCorrectPoly(spec.ec);
        var padded = dataBytes.slice();
        for (var p = 0; p < spec.ec; p++) padded.push(0);
        var ecBytes = polyMod(padded, rsPoly);
        while (ecBytes.length < spec.ec) ecBytes.unshift(0);
        var codewords = dataBytes.concat(ecBytes);

        // Initialize matrix (null = unassigned)
        var mat = [];
        for (var r = 0; r < size; r++) {
            var row = [];
            for (var c = 0; c < size; c++) row.push(null);
            mat.push(row);
        }

        function setFinder(row, col) {
            for (var dr = -1; dr <= 7; dr++) {
                for (var dc = -1; dc <= 7; dc++) {
                    var rr = row + dr;
                    var cc = col + dc;
                    if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
                    var isDark = (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
                        (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6)) ||
                        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
                    mat[rr][cc] = isDark;
                }
            }
        }

        setFinder(0, 0);
        setFinder(size - 7, 0);
        setFinder(0, size - 7);

        // Alignment patterns
        for (var ai = 0; ai < spec.align.length; ai++) {
            for (var aj = 0; aj < spec.align.length; aj++) {
                var ar = spec.align[ai];
                var ac = spec.align[aj];
                if (mat[ar][ac] !== null) continue;
                for (var dr2 = -2; dr2 <= 2; dr2++) {
                    for (var dc2 = -2; dc2 <= 2; dc2++) {
                        mat[ar + dr2][ac + dc2] =
                            (Math.abs(dr2) === 2 || Math.abs(dc2) === 2 || (dr2 === 0 && dc2 === 0));
                    }
                }
            }
        }

        // Timing patterns
        for (var ti = 8; ti < size - 8; ti++) {
            if (mat[ti][6] === null) mat[ti][6] = (ti % 2 === 0);
            if (mat[6][ti] === null) mat[6][ti] = (ti % 2 === 0);
        }

        // Dark module + format info (EC Level L = 01, Mask 0 = 000 => 01000 = 8)
        var maskPattern = 0;
        var formatBits = getBchTypeInfo((1 << 3) | maskPattern);
        for (var fi = 0; fi < 15; fi++) {
            var mod = ((formatBits >>> fi) & 1) === 1;
            if (fi < 6) mat[fi][8] = mod;
            else if (fi < 8) mat[fi + 1][8] = mod;
            else mat[size - 15 + fi][8] = mod;

            if (fi < 8) mat[8][size - fi - 1] = mod;
            else if (fi < 9) mat[8][15 - fi] = mod;
            else mat[8][15 - fi - 1] = mod;
        }
        mat[size - 8][8] = true;

        // Place data bits with mask 0 ((row + col) % 2 === 0)
        var inc = -1;
        var curRow = size - 1;
        var bitIdx = 7;
        var byteIdx = 0;
        for (var col = size - 1; col > 0; col -= 2) {
            if (col === 6) col--;
            while (true) {
                for (var cOff = 0; cOff < 2; cOff++) {
                    if (mat[curRow][col - cOff] === null) {
                        var dark = false;
                        if (byteIdx < codewords.length) {
                            dark = ((codewords[byteIdx] >>> bitIdx) & 1) === 1;
                        }
                        if (((curRow + (col - cOff)) % 2) === 0) dark = !dark;
                        mat[curRow][col - cOff] = dark;
                        bitIdx--;
                        if (bitIdx === -1) {
                            byteIdx++;
                            bitIdx = 7;
                        }
                    }
                }
                curRow += inc;
                if (curRow < 0 || curRow >= size) {
                    curRow -= inc;
                    inc = -inc;
                    break;
                }
            }
        }

        return mat;
    }

    global.PureTvQr = {
        renderToCanvas: function (canvas, text, pixelSize) {
            if (!canvas) return;
            var mat = generateMatrix(text);
            var n = mat.length;
            var quiet = 2;
            var total = n + quiet * 2;
            var dim = pixelSize || 240;
            var cell = Math.floor(dim / total);
            var actual = cell * total;
            canvas.width = actual;
            canvas.height = actual;
            var ctx = canvas.getContext('2d');
            ctx.fillStyle = '#FFFFFF';
            ctx.fillRect(0, 0, actual, actual);
            ctx.fillStyle = '#111111';
            for (var r = 0; r < n; r++) {
                for (var c = 0; c < n; c++) {
                    if (mat[r][c]) {
                        ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
                    }
                }
            }
        }
    };
})(window);
