'use strict';

/**
 * PureTV for LG webOS — ES5/Node 6+ port of core/adblock & core/stream HLS logic.
 * Mirrors:
 *   - AdMarkers.kt
 *   - HlsMasterParser (StreamResolver.kt)
 *   - ManifestRewriter.kt
 *   - TwitchPrefetch.kt
 *   - HlsTimelineNormalizer.kt
 */

var AD_SIGNIFIER = 'stitched';
var AD_SIGNIFIERS = [
    AD_SIGNIFIER,
    '#EXT-X-CUE-OUT',
    'twitch-ad-commercial',
    'X-TV-TWITCH-AD-',
    'SCTE35-OUT',
    ',Amazon'
];

function isAdDateRange(line) {
    if (!startsWith(line, '#EXT-X-DATERANGE')) return false;
    return containsIgnoreCase(line, AD_SIGNIFIER) ||
        containsIgnoreCase(line, 'twitch-ad-commercial') ||
        containsIgnoreCase(line, 'X-TV-TWITCH-AD-') ||
        containsIgnoreCase(line, 'SCTE35-OUT');
}

function isAmazonExtinf(line) {
    return startsWith(line, '#EXTINF:') &&
        (containsIgnoreCase(line, ',amazon') || containsIgnoreCase(line, 'amazon|'));
}

function containsIgnoreCase(haystack, needle) {
    if (!haystack || !needle) return false;
    return haystack.toLowerCase().indexOf(needle.toLowerCase()) !== -1;
}

function startsWith(str, prefix) {
    if (!str || !prefix) return false;
    return str.indexOf(prefix) === 0;
}

function splitLines(text) {
    if (!text) return [];
    return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

// ---- AdMarkers ---------------------------------------------------------------

var AdMarkers = {
    SIGNIFIER: AD_SIGNIFIER,
    SIGNIFIERS: AD_SIGNIFIERS,
    containsAds: function (playlist) {
        if (!playlist) return false;
        for (var i = 0; i < AD_SIGNIFIERS.length; i++) {
            if (containsIgnoreCase(playlist, AD_SIGNIFIERS[i])) return true;
        }
        return false;
    },
    estimateAdRemainingSec: function (playlist, nowMs) {
        if (!playlist) return null;
        nowMs = nowMs || Date.now();
        var lines = splitLines(playlist);
        var bestRemaining = null;
        var cueDuration = null;

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line) continue;

            // #EXT-X-CUE-OUT-CONT:ElapsedTime=12.0,Duration=30.0 or #EXT-X-CUE-OUT-CONT:12/30
            if (startsWith(line, '#EXT-X-CUE-OUT-CONT:')) {
                var slashMatch = /([0-9]*\.?[0-9]+)\s*\/\s*([0-9]*\.?[0-9]+)/.exec(line);
                if (slashMatch) {
                    var elap = parseFloat(slashMatch[1]);
                    var tot = parseFloat(slashMatch[2]);
                    if (!isNaN(elap) && !isNaN(tot) && tot > 0) {
                        var rem = Math.max(1, Math.ceil(tot - elap));
                        if (bestRemaining === null || rem > bestRemaining) bestRemaining = rem;
                    }
                }
            } else if (isAdDateRange(line)) {
                var colon = line.indexOf(':');
                var attrs = parseAttributeList(colon >= 0 ? line.substring(colon + 1) : '');
                var dur = parseFloat(attrs.DURATION || attrs['PLANNED-DURATION'] || attrs['X-TV-TWITCH-AD-POD-LENGTH'] || '');
                var startIso = attrs['START-DATE'];
                if (!isNaN(dur) && dur > 0) {
                    if (startIso) {
                        var startMs = Date.parse(startIso);
                        if (!isNaN(startMs)) {
                            var endMs = startMs + dur * 1000;
                            var remMs = endMs - nowMs;
                            if (remMs > 0 && remMs < 600000) {
                                var remSec = Math.ceil(remMs / 1000);
                                if (bestRemaining === null || remSec > bestRemaining) bestRemaining = remSec;
                            }
                        }
                    } else if (cueDuration === null || dur > cueDuration) {
                        cueDuration = Math.ceil(dur);
                    }
                }
            } else if (startsWith(line, '#EXT-X-CUE-OUT:')) {
                var d = parseCueOutDuration(line);
                if (d !== null && d > 0 && (cueDuration === null || d > cueDuration)) {
                    cueDuration = Math.ceil(d);
                }
            }
        }

        return bestRemaining !== null ? bestRemaining : cueDuration;
    }
};

// ---- HlsMasterParser ---------------------------------------------------------

var AUDIO_ONLY_GROUP = 'audio_only';
var VIDEO_CODEC_PREFIXES = ['avc', 'hvc', 'hev', 'av01', 'vp09'];

function parseAttributeList(raw) {
    var map = {};
    if (!raw) return map;
    var key = '';
    var val = '';
    var inQuotes = false;
    var readingKey = true;

    function flush() {
        var k = key.trim();
        if (k.length > 0) {
            var v = val.trim();
            if (v.length >= 2 && v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') {
                v = v.substring(1, v.length - 1);
            }
            map[k] = v;
        }
        key = '';
        val = '';
        readingKey = true;
    }

    for (var i = 0; i < raw.length; i++) {
        var c = raw.charAt(i);
        if (c === '"') {
            inQuotes = !inQuotes;
        } else if (c === '=' && readingKey && !inQuotes) {
            readingKey = false;
        } else if (c === ',' && !inQuotes) {
            flush();
        } else if (readingKey) {
            key += c;
        } else {
            val += c;
        }
    }
    flush();
    return map;
}

function isAudioOnlyStreamInf(line) {
    var colon = line.indexOf(':');
    var attrs = parseAttributeList(colon >= 0 ? line.substring(colon + 1) : '');
    if (attrs.VIDEO === AUDIO_ONLY_GROUP) return true;
    if (!attrs.CODECS) return false;
    var codecs = attrs.CODECS.split(',');
    for (var i = 0; i < codecs.length; i++) {
        var c = codecs[i].trim().toLowerCase();
        for (var j = 0; j < VIDEO_CODEC_PREFIXES.length; j++) {
            if (startsWith(c, VIDEO_CODEC_PREFIXES[j])) return false;
        }
    }
    return true;
}

function qualityLabel(nameHint, resolution, frameRate, isAudioOnly) {
    if (isAudioOnly) return { key: 'audio_only', label: 'Audio Only', sortOrder: 99999 };
    var lower = (nameHint || '').toLowerCase();
    if (lower === 'chunked') {
        var fpsStr = frameRate >= 50 ? Math.round(frameRate) : '';
        var hMatch = resolution && resolution.indexOf('x') !== -1 ? resolution.split('x')[1] + 'p' : '';
        var suffix = hMatch ? ' (' + hMatch + fpsStr + ')' : '';
        return { key: 'source', label: 'Source' + suffix, sortOrder: 0 };
    }
    var h = 0;
    if (resolution && resolution.indexOf('x') !== -1) {
        h = parseInt(resolution.split('x')[1], 10) || 0;
    }
    var fps = frameRate >= 48 ? Math.round(frameRate) : 0;
    var lbl = h > 0 ? (h + 'p' + (fps ? fps : '')) : (nameHint || 'Auto');
    var sort = h > 0 ? (10000 - h * 10 - (fps >= 48 ? 1 : 0)) : 50;
    return { key: lbl.toLowerCase(), label: lbl, sortOrder: sort };
}

function pixelCount(resolution) {
    if (!resolution) return 0;
    var parts = resolution.split('x');
    if (parts.length !== 2) return 0;
    var w = parseInt(parts[0], 10) || 0;
    var h = parseInt(parts[1], 10) || 0;
    return w * h;
}

var HlsMasterParser = {
    parseAttributeList: parseAttributeList,

    parseVariants: function (masterPlaylist) {
        var variants = [];
        var lines = splitLines(masterPlaylist);
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (startsWith(line, '#EXT-X-STREAM-INF')) {
                var colon = line.indexOf(':');
                var attrs = parseAttributeList(colon >= 0 ? line.substring(colon + 1) : '');
                var url = (i + 1 < lines.length) ? lines[i + 1].trim() : '';
                if (url && !startsWith(url, '#')) {
                    var resolution = attrs.RESOLUTION || '';
                    var frameRate = parseFloat(attrs['FRAME-RATE']) || 0;
                    var bandwidth = parseInt(attrs.BANDWIDTH, 10) || 0;
                    var nameHint = attrs.VIDEO || resolution;
                    var audioOnly = isAudioOnlyStreamInf(line);
                    var q = qualityLabel(nameHint, resolution, frameRate, audioOnly);
                    variants.push({
                        key: q.key,
                        label: q.label,
                        sortOrder: q.sortOrder,
                        isAudioOnly: audioOnly,
                        resolution: resolution,
                        frameRate: frameRate,
                        bandwidth: bandwidth,
                        url: url
                    });
                    i++;
                }
            }
        }
        variants.sort(function (a, b) {
            if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
            return b.bandwidth - a.bandwidth;
        });
        return variants;
    },

    selectVariantUrl: function (masterPlaylist, targetResolution, targetFrameRate) {
        var wantAudio = !targetResolution;
        var all = HlsMasterParser.parseVariants(masterPlaylist);
        var variants = [];
        for (var i = 0; i < all.length; i++) {
            if (all[i].isAudioOnly === wantAudio) variants.push(all[i]);
        }
        if (variants.length === 0) return null;

        for (var j = 0; j < variants.length; j++) {
            if (variants[j].resolution === targetResolution && Math.abs(variants[j].frameRate - targetFrameRate) < 1.0) {
                return variants[j].url;
            }
        }
        for (var k = 0; k < variants.length; k++) {
            if (variants[k].resolution === targetResolution) {
                return variants[k].url;
            }
        }
        var targetPixels = pixelCount(targetResolution);
        var best = variants[0];
        var bestDiff = Math.abs(pixelCount(best.resolution) - targetPixels);
        for (var m = 1; m < variants.length; m++) {
            var diff = Math.abs(pixelCount(variants[m].resolution) - targetPixels);
            if (diff < bestDiff) {
                best = variants[m];
                bestDiff = diff;
            }
        }
        return best.url;
    },

    forPlayback: function (master, audioOnly) {
        var lines = splitLines(master);
        var hasAudioOnly = false;
        for (var a = 0; a < lines.length; a++) {
            if (startsWith(lines[a], '#EXT-X-STREAM-INF') && isAudioOnlyStreamInf(lines[a])) {
                hasAudioOnly = true;
                break;
            }
        }
        if (!hasAudioOnly) return master;
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (startsWith(line, '#EXT-X-STREAM-INF')) {
                var uri = (i + 1 < lines.length) ? lines[i + 1] : null;
                var keep = isAudioOnlyStreamInf(line) === !!audioOnly;
                if (keep) out.push(line);
                if (uri !== null && uri.trim() !== '' && !startsWith(uri, '#')) {
                    if (keep) out.push(uri);
                    i++;
                }
            } else if (startsWith(line, '#EXT-X-MEDIA')) {
                var colon = line.indexOf(':');
                var group = parseAttributeList(colon >= 0 ? line.substring(colon + 1) : '')['GROUP-ID'] || '';
                if ((group === AUDIO_ONLY_GROUP) === !!audioOnly) out.push(line);
            } else {
                out.push(line);
            }
        }
        return out.join('\n').replace(/\n+$/, '') + '\n';
    }
};

// ---- ManifestRewriter --------------------------------------------------------

var DEFAULT_AD_SEGMENT_SECONDS = 2.0;
var DURATION_EPSILON = 0.001;

function isStructuralHeaderTag(line) {
    return startsWith(line, '#EXTM3U') ||
        startsWith(line, '#EXT-X-VERSION') ||
        startsWith(line, '#EXT-X-TARGETDURATION') ||
        startsWith(line, '#EXT-X-MEDIA-SEQUENCE') ||
        startsWith(line, '#EXT-X-DISCONTINUITY-SEQUENCE') ||
        startsWith(line, '#EXT-X-PLAYLIST-TYPE') ||
        startsWith(line, '#EXT-X-INDEPENDENT-SEGMENTS') ||
        startsWith(line, '#EXT-X-ALLOW-CACHE') ||
        startsWith(line, '#EXT-X-START') ||
        startsWith(line, '#EXT-X-MAP') ||
        startsWith(line, '#EXT-X-TWITCH');
}

function parseExtinfSeconds(line) {
    var rest = line.substring('#EXTINF:'.length);
    var comma = rest.indexOf(',');
    var numStr = (comma >= 0 ? rest.substring(0, comma) : rest).trim();
    var v = parseFloat(numStr);
    return isNaN(v) ? null : v;
}

function parseDuration(line) {
    var m = /(?:^|[,:])DURATION=([0-9]*\.?[0-9]+)/.exec(line);
    if (!m) return null;
    var v = parseFloat(m[1]);
    return isNaN(v) ? null : v;
}

function parseCueOutDuration(line) {
    var d = parseDuration(line);
    if (d !== null) return d;
    var colon = line.indexOf(':');
    if (colon < 0) return null;
    var v = parseFloat(line.substring(colon + 1).trim());
    return isNaN(v) ? null : v;
}

function replaceNumericHeader(lines, prefix, value) {
    for (var i = 0; i < lines.length; i++) {
        if (startsWith(lines[i], prefix)) {
            lines[i] = prefix + value;
            return;
        }
    }
    var mediaSeqIdx = -1;
    for (var j = 0; j < lines.length; j++) {
        if (startsWith(lines[j], '#EXT-X-MEDIA-SEQUENCE:')) {
            mediaSeqIdx = j;
            break;
        }
    }
    if (mediaSeqIdx >= 0) {
        lines.splice(mediaSeqIdx + 1, 0, prefix + value);
    } else {
        lines.push(prefix + value);
    }
}

function repairLiveSequenceAfterRemoval(rawLines, cleaned, lastRemovedSegmentIndex, retainedSegments) {
    if (lastRemovedSegmentIndex < 0) return cleaned;

    var mediaSequenceLine = null;
    for (var i = 0; i < rawLines.length; i++) {
        if (startsWith(rawLines[i], '#EXT-X-MEDIA-SEQUENCE:')) {
            mediaSequenceLine = rawLines[i];
            break;
        }
    }
    if (!mediaSequenceLine) return cleaned;
    var mediaSequence = parseInt(mediaSequenceLine.substring('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
    if (isNaN(mediaSequence)) return cleaned;

    var firstPostAd = null;
    for (var j = 0; j < retainedSegments.length; j++) {
        if (retainedSegments[j].rawIndex > lastRemovedSegmentIndex) {
            firstPostAd = retainedSegments[j];
            break;
        }
    }
    if (!firstPostAd) return cleaned;

    var previousUriLine = -1;
    for (var k = 0; k < retainedSegments.length; k++) {
        if (retainedSegments[k].cleanedLineIndex < firstPostAd.cleanedLineIndex) {
            previousUriLine = retainedSegments[k].cleanedLineIndex;
        }
    }

    var suffix = [];
    for (var s = previousUriLine + 1; s < cleaned.length; s++) {
        if (!isStructuralHeaderTag(cleaned[s])) {
            suffix.push(cleaned[s]);
        }
    }

    var firstSuffixUri = -1;
    for (var u = 0; u < suffix.length; u++) {
        var t = suffix[u].trim();
        if (t !== '' && !startsWith(t, '#')) {
            firstSuffixUri = u;
            break;
        }
    }
    if (firstSuffixUri < 0) return cleaned;

    for (var d = firstSuffixUri - 1; d >= 0; d--) {
        if (suffix[d].trim() === '#EXT-X-DISCONTINUITY') {
            suffix.splice(d, 1);
        }
    }

    var discontinuitiesBefore = 0;
    for (var r = 0; r < firstPostAd.rawLineIndex && r < rawLines.length; r++) {
        if (rawLines[r].trim() === '#EXT-X-DISCONTINUITY') discontinuitiesBefore++;
    }

    var originalDiscSeq = 0;
    for (var m = 0; m < rawLines.length; m++) {
        if (startsWith(rawLines[m], '#EXT-X-DISCONTINUITY-SEQUENCE:')) {
            var parsedDisc = parseInt(rawLines[m].substring('#EXT-X-DISCONTINUITY-SEQUENCE:'.length).trim(), 10);
            if (!isNaN(parsedDisc)) originalDiscSeq = parsedDisc;
            break;
        }
    }

    var headers = [];
    var hasDiscHeader = false;
    for (var h = 0; h < cleaned.length; h++) {
        if (isStructuralHeaderTag(cleaned[h])) {
            headers.push(cleaned[h]);
            if (startsWith(cleaned[h], '#EXT-X-DISCONTINUITY-SEQUENCE:')) hasDiscHeader = true;
        }
    }

    replaceNumericHeader(headers, '#EXT-X-MEDIA-SEQUENCE:', mediaSequence + firstPostAd.rawIndex);
    if (discontinuitiesBefore > 0 || hasDiscHeader) {
        replaceNumericHeader(headers, '#EXT-X-DISCONTINUITY-SEQUENCE:', originalDiscSeq + discontinuitiesBefore);
    }

    return headers.concat(suffix);
}

function startsWithUnmarkedAdTail(playlist) {
    var sawLeadingSegment = false;
    var sawBareDiscontinuity = false;
    var lines = splitLines(playlist);
    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (line === '') continue;
        if (isAdDateRange(line)) {
            return sawLeadingSegment && sawBareDiscontinuity;
        }
        if (startsWith(line, '#EXT-X-CUE-OUT')) {
            return sawLeadingSegment && sawBareDiscontinuity;
        }
        if (startsWith(line, '#EXT-X-DISCONTINUITY-SEQUENCE')) continue;
        if (startsWith(line, '#EXT-X-DISCONTINUITY')) {
            if (sawLeadingSegment) sawBareDiscontinuity = true;
        } else if (!startsWith(line, '#')) {
            sawLeadingSegment = true;
        }
    }
    return false;
}

var ManifestRewriter = {
    filter: function (rawPlaylist, assumeStartInAdBreak) {
        var lines = splitLines(rawPlaylist);
        var cleaned = [];
        var retainedSegments = [];
        var rawSegmentIndex = -1;
        var lastRemovedSegmentIndex = -1;
        var inAdBreak = !!assumeStartInAdBreak;
        var adSegmentsThisPod = 0;
        var removedSegments = 0;
        var sawAdMarkers = !!assumeStartInAdBreak;
        var podDurationTarget = 0.0;
        var consumedAdSeconds = 0.0;
        var pendingSegmentSeconds = DEFAULT_AD_SEGMENT_SECONDS;
        var skipNextAmazonUri = false;

        function appendSpliceDiscontinuity() {
            if (cleaned.length === 0 || cleaned[cleaned.length - 1] !== '#EXT-X-DISCONTINUITY') {
                cleaned.push('#EXT-X-DISCONTINUITY');
            }
        }

        function podDurationConsumed() {
            return podDurationTarget <= 0.0 || (consumedAdSeconds + DURATION_EPSILON) >= podDurationTarget;
        }

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];
            var trimmed = line.trim();
            var isSegmentUri = trimmed !== '' && !startsWith(trimmed, '#');
            if (isSegmentUri) rawSegmentIndex++;

            if (isStructuralHeaderTag(line)) {
                cleaned.push(line);
            } else if (isAdDateRange(line)) {
                if (!inAdBreak) {
                    inAdBreak = true;
                    adSegmentsThisPod = 0;
                    consumedAdSeconds = 0.0;
                }
                var d1 = parseDuration(line);
                if (d1 !== null && d1 > podDurationTarget) podDurationTarget = d1;
                sawAdMarkers = true;
            } else if (!inAdBreak && isAmazonExtinf(line)) {
                // Unmarked Amazon ad segment outside a DATERANGE/CUE-OUT bracket:
                // drop this EXTINF and its immediately following segment URI.
                skipNextAmazonUri = true;
                sawAdMarkers = true;
            } else if (!inAdBreak && skipNextAmazonUri && isSegmentUri) {
                skipNextAmazonUri = false;
                removedSegments++;
                lastRemovedSegmentIndex = rawSegmentIndex;
                sawAdMarkers = true;
            } else if (startsWith(line, '#EXT-X-CUE-OUT')) {
                if (!inAdBreak) {
                    inAdBreak = true;
                    adSegmentsThisPod = 0;
                    consumedAdSeconds = 0.0;
                }
                var d2 = parseCueOutDuration(line);
                if (d2 !== null && d2 > podDurationTarget) podDurationTarget = d2;
                sawAdMarkers = true;
            } else if (startsWith(line, '#EXT-X-CUE-IN')) {
                if (inAdBreak) {
                    inAdBreak = false;
                    podDurationTarget = 0.0;
                    appendSpliceDiscontinuity();
                }
            } else if (inAdBreak && startsWith(line, '#EXT-X-DISCONTINUITY')) {
                if (adSegmentsThisPod > 0 && podDurationConsumed()) {
                    inAdBreak = false;
                    podDurationTarget = 0.0;
                    appendSpliceDiscontinuity();
                }
            } else if (startsWith(line, '#EXT-X-DISCONTINUITY')) {
                appendSpliceDiscontinuity();
            } else if (inAdBreak && startsWith(line, '#EXTINF')) {
                var sec = parseExtinfSeconds(line);
                pendingSegmentSeconds = sec !== null ? sec : DEFAULT_AD_SEGMENT_SECONDS;
            } else if (inAdBreak && startsWith(line, '#')) {
                // drop per-segment ad tags
            } else if (inAdBreak && trimmed !== '') {
                adSegmentsThisPod++;
                removedSegments++;
                lastRemovedSegmentIndex = rawSegmentIndex;
                consumedAdSeconds += pendingSegmentSeconds;
                pendingSegmentSeconds = DEFAULT_AD_SEGMENT_SECONDS;
            } else if (inAdBreak) {
                // swallow blank line inside pod
            } else {
                cleaned.push(line);
                if (isSegmentUri) {
                    retainedSegments.push({
                        rawIndex: rawSegmentIndex,
                        rawLineIndex: i,
                        cleanedLineIndex: cleaned.length - 1
                    });
                }
            }
        }

        var seqSafe = repairLiveSequenceAfterRemoval(lines, cleaned, lastRemovedSegmentIndex, retainedSegments);
        return {
            content: seqSafe.join('\n'),
            adSegmentsRemoved: removedSegments,
            containedAds: sawAdMarkers || removedSegments > 0
        };
    },

    filterPlaylist: function (playlistContent) {
        var filtered = ManifestRewriter.filter(playlistContent, false);
        if (AdMarkers.containsAds(playlistContent) &&
            (filtered.adSegmentsRemoved === 0 || startsWithUnmarkedAdTail(playlistContent))) {
            return ManifestRewriter.filter(playlistContent, true);
        }
        return filtered;
    }
};

// ---- TwitchPrefetch ----------------------------------------------------------

var PREFETCH_TAG = '#EXT-X-TWITCH-PREFETCH:';
var TARGET_DURATION_TAG = '#EXT-X-TARGETDURATION:';

var TwitchPrefetch = {
    strip: function (playlist) {
        if (!playlist || playlist.indexOf(PREFETCH_TAG) === -1) return playlist;
        var lines = splitLines(playlist);
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            if (!startsWith(lines[i], PREFETCH_TAG)) out.push(lines[i]);
        }
        return out.join('\n');
    },

    promote: function (playlist) {
        if (!playlist || playlist.indexOf(PREFETCH_TAG) === -1) return playlist;
        var lines = splitLines(playlist);
        var listed = {};
        var lastDuration = '2.000';
        for (var i = 0; i < lines.length; i++) {
            var t = lines[i].trim();
            if (t !== '' && !startsWith(t, '#')) {
                listed[t] = true;
            } else if (startsWith(lines[i], '#EXTINF:')) {
                var rest = lines[i].substring('#EXTINF:'.length);
                var comma = rest.indexOf(',');
                var d = (comma >= 0 ? rest.substring(0, comma) : rest).trim();
                if (!isNaN(parseFloat(d))) lastDuration = d;
            }
        }
        var out = [];
        for (var j = 0; j < lines.length; j++) {
            if (!startsWith(lines[j], PREFETCH_TAG)) {
                out.push(lines[j]);
            } else {
                var uri = lines[j].substring(PREFETCH_TAG.length).trim();
                if (uri && !listed[uri]) {
                    out.push('#EXTINF:' + lastDuration + ',live');
                    out.push(uri);
                }
            }
        }
        return out.join('\n');
    },

    tightenTargetDuration: function (playlist) {
        var lines = splitLines(playlist);
        var idx = -1;
        var longest = 0;
        for (var i = 0; i < lines.length; i++) {
            if (idx === -1 && startsWith(lines[i], TARGET_DURATION_TAG)) idx = i;
            if (startsWith(lines[i], '#EXTINF:')) {
                var sec = parseExtinfSeconds(lines[i]);
                if (sec !== null && sec > longest) longest = sec;
            }
        }
        if (idx === -1 || longest <= 0) return playlist;
        var declared = parseInt(lines[idx].substring(TARGET_DURATION_TAG.length).trim(), 10);
        if (isNaN(declared)) return playlist;
        var tight = Math.max(1, Math.floor(longest + 0.5));
        if (tight >= declared) return playlist;
        lines[idx] = TARGET_DURATION_TAG + tight;
        return lines.join('\n');
    },

    liveEdge: function (playlist, promotePrefetch) {
        var tightened = TwitchPrefetch.tightenTargetDuration(playlist);
        return promotePrefetch ? TwitchPrefetch.promote(tightened) : TwitchPrefetch.strip(tightened);
    }
};

// ---- HlsTimelineNormalizer ---------------------------------------------------

var MEDIA_SEQ = '#EXT-X-MEDIA-SEQUENCE:';
var DISC_SEQ = '#EXT-X-DISCONTINUITY-SEQUENCE:';
var LIVE_SEQ = '#EXT-X-TWITCH-LIVE-SEQUENCE:';
var ELAPSED_SECS = '#EXT-X-TWITCH-ELAPSED-SECS:';

function parseHeaderInt(playlist, prefix) {
    var lines = splitLines(playlist);
    for (var i = 0; i < lines.length; i++) {
        if (startsWith(lines[i], prefix)) {
            var v = parseInt(lines[i].substring(prefix.length).trim(), 10);
            return isNaN(v) ? null : v;
        }
    }
    return null;
}

function parseHeaderFloat(playlist, prefix) {
    var lines = splitLines(playlist);
    for (var i = 0; i < lines.length; i++) {
        if (startsWith(lines[i], prefix)) {
            var v = parseFloat(lines[i].substring(prefix.length).trim());
            return isNaN(v) ? null : v;
        }
    }
    return null;
}

function isPersistentHeader(line) {
    return startsWith(line, '#EXTM3U') ||
        startsWith(line, '#EXT-X-VERSION') ||
        startsWith(line, '#EXT-X-TARGETDURATION') ||
        startsWith(line, MEDIA_SEQ) ||
        startsWith(line, DISC_SEQ) ||
        startsWith(line, '#EXT-X-PLAYLIST-TYPE') ||
        startsWith(line, '#EXT-X-INDEPENDENT-SEGMENTS') ||
        startsWith(line, '#EXT-X-ALLOW-CACHE') ||
        startsWith(line, '#EXT-X-START') ||
        startsWith(line, '#EXT-X-MAP') ||
        startsWith(line, LIVE_SEQ) ||
        startsWith(line, ELAPSED_SECS) ||
        startsWith(line, '#EXT-X-TWITCH-TOTAL-SECS') ||
        startsWith(line, '#EXT-X-DATERANGE');
}

function HlsTimelineNormalizer(maxEntries) {
    this.maxEntries = maxEntries || 32;
    this.floors = {};
    this.order = [];
}

HlsTimelineNormalizer.prototype.normalize = function (key, playlist) {
    var mediaSequence = parseHeaderInt(playlist, MEDIA_SEQ);
    if (mediaSequence === null) {
        return { content: playlist, sequenceNormalized: false, segmentsTrimmed: 0, mediaSequence: null };
    }
    var canonical = parseHeaderInt(playlist, LIVE_SEQ);
    if (canonical === null) {
        var elapsed = parseHeaderFloat(playlist, ELAPSED_SECS);
        if (elapsed !== null) canonical = Math.round(elapsed / 2.0);
    }

    var content = playlist;
    var normalized = false;
    if (canonical !== null && canonical !== mediaSequence) {
        var lines = splitLines(content);
        replaceNumericHeader(lines, MEDIA_SEQ, canonical);
        content = lines.join('\n');
        normalized = true;
    }

    var currentSeq = parseHeaderInt(content, MEDIA_SEQ);
    if (currentSeq === null) currentSeq = mediaSequence;

    var floor = this.floors.hasOwnProperty(key) ? this.floors[key] : null;
    var trimmed = 0;
    if (floor !== null && currentSeq < floor) {
        var res = this._trimLeadingSegments(content, floor);
        content = res.content;
        trimmed = res.trimmed;
        var afterSeq = parseHeaderInt(content, MEDIA_SEQ);
        currentSeq = afterSeq !== null ? afterSeq : floor;
    }

    var nextFloor = floor !== null ? Math.max(floor, currentSeq) : currentSeq;
    this.floors[key] = nextFloor;
    var existingIdx = this.order.indexOf(key);
    if (existingIdx !== -1) this.order.splice(existingIdx, 1);
    this.order.push(key);
    while (this.order.length > this.maxEntries) {
        var oldest = this.order.shift();
        delete this.floors[oldest];
    }

    return { content: content, sequenceNormalized: normalized, segmentsTrimmed: trimmed, mediaSequence: currentSeq };
};

HlsTimelineNormalizer.prototype._trimLeadingSegments = function (playlist, sequenceFloor) {
    var lines = splitLines(playlist);
    var current = parseHeaderInt(playlist, MEDIA_SEQ);
    if (current === null) return { content: playlist, trimmed: 0 };

    var uriLines = [];
    for (var i = 0; i < lines.length; i++) {
        var t = lines[i].trim();
        if (t !== '' && !startsWith(t, '#')) uriLines.push(i);
    }

    var requestedDrop = Math.max(0, sequenceFloor - current);
    var dropCount = Math.min(requestedDrop, uriLines.length);
    if (dropCount === 0) return { content: playlist, trimmed: 0 };

    var cutAfter = uriLines[dropCount - 1] + 1;
    var removedDuration = 0;
    var removedDisc = 0;
    for (var r = 0; r < cutAfter; r++) {
        if (startsWith(lines[r], '#EXTINF:')) {
            var sec = parseExtinfSeconds(lines[r]);
            if (sec !== null) removedDuration += sec;
        } else if (lines[r].trim() === '#EXT-X-DISCONTINUITY') {
            removedDisc++;
        }
    }

    var firstUriLine = uriLines.length > 0 ? uriLines[0] : lines.length;
    var headers = [];
    var hasLiveSeq = false;
    var hasElapsed = false;
    var hasDiscSeq = false;
    for (var h = 0; h < firstUriLine; h++) {
        if (isPersistentHeader(lines[h])) {
            headers.push(lines[h]);
            if (startsWith(lines[h], LIVE_SEQ)) hasLiveSeq = true;
            if (startsWith(lines[h], ELAPSED_SECS)) hasElapsed = true;
            if (startsWith(lines[h], DISC_SEQ)) hasDiscSeq = true;
        }
    }

    replaceNumericHeader(headers, MEDIA_SEQ, sequenceFloor);
    if (hasLiveSeq) replaceNumericHeader(headers, LIVE_SEQ, sequenceFloor);
    if (removedDuration > 0 && hasElapsed) {
        var elapsed = parseHeaderFloat(playlist, ELAPSED_SECS) || 0;
        replaceNumericHeader(headers, ELAPSED_SECS, (elapsed + removedDuration).toFixed(3));
    }
    if (removedDisc > 0 || hasDiscSeq) {
        var prior = parseHeaderInt(playlist, DISC_SEQ) || 0;
        replaceNumericHeader(headers, DISC_SEQ, prior + removedDisc);
    }

    var suffix = [];
    for (var s = cutAfter; s < lines.length; s++) {
        if (!isPersistentHeader(lines[s])) suffix.push(lines[s]);
    }

    return { content: headers.concat(suffix).join('\n'), trimmed: dropCount };
};

function segmentCount(playlist) {
    var lines = splitLines(playlist);
    var count = 0;
    for (var i = 0; i < lines.length; i++) {
        var t = lines[i].trim();
        if (t !== '' && !startsWith(t, '#')) count++;
    }
    return count;
}

module.exports = {
    AdMarkers: AdMarkers,
    HlsMasterParser: HlsMasterParser,
    ManifestRewriter: ManifestRewriter,
    TwitchPrefetch: TwitchPrefetch,
    HlsTimelineNormalizer: HlsTimelineNormalizer,
    segmentCount: segmentCount
};
