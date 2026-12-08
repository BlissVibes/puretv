package com.puretv.twitch.desktop.player

/**
 * Dual-mode aggressive reconnect watchdog for live playback.
 *
 * Detects BOTH:
 *   1. Mid-stream stalls (player reports PLAYING or buffering, clock stops moving)
 *   2. Initial-load hangs (stuck buffering before the first frame ever advances)
 *
 * Modes:
 *   - "realtime": Aggressive Live (4.0s stall / 7.0s initial load) — snaps back to live.
 *   - "buffer": Aggressive Resume (5.0s stall / 8.0s initial load) — records
 *     [lastPlayingWallMs] so the local proxy can resume from its 90s segment ring buffer.
 */
internal class PlaybackStallWatchdog(
    private val stallThresholdMs: Long = 8_000,
    private val initialThresholdMs: Long = 15_000,
) {
    private var lastPositionMs: Long? = null
    private var lastProgressAtMs: Long? = null
    private var startedAtMs: Long? = null
    private var hasObservedProgress = false

    /** Wall-clock timestamp of the most recent observed playback progress (for Resume mode). */
    @Volatile
    var lastPlayingWallMs: Long = 0L
        private set

    fun sample(
        status: PlayerStatus,
        nowMs: Long,
        mode: String = "realtime",
        userPaused: Boolean = false,
    ): Boolean {
        if (userPaused) {
            lastProgressAtMs = nowMs
            startedAtMs = nowMs
            return false
        }

        val threshold = if (mode == "buffer") (stallThresholdMs + 1_000L) else stallThresholdMs
        val initThreshold = if (mode == "buffer") (initialThresholdMs + 1_000L) else initialThresholdMs

        if (startedAtMs == null) startedAtMs = nowMs

        if (!status.isPlaying) {
            // Stuck buffering / not playing while not user-paused: fire after threshold
            val sinceStart = nowMs - (lastProgressAtMs ?: startedAtMs ?: nowMs)
            val limit = if (hasObservedProgress) threshold else initThreshold
            if (sinceStart >= limit) {
                lastProgressAtMs = nowMs
                startedAtMs = nowMs
                return true
            }
            return false
        }

        val previousPosition = lastPositionMs
        if (previousPosition == null || status.positionMs != previousPosition) {
            if (previousPosition != null) {
                hasObservedProgress = true
                lastPlayingWallMs = nowMs
            }
            lastPositionMs = status.positionMs
            lastProgressAtMs = nowMs
            return false
        }

        val progressAt = lastProgressAtMs ?: nowMs.also { lastProgressAtMs = it }
        val limit = if (hasObservedProgress) threshold else initThreshold
        if (nowMs - progressAt < limit) return false

        lastProgressAtMs = nowMs
        return true
    }

    fun reset(clearResumePoint: Boolean = false) {
        lastPositionMs = null
        lastProgressAtMs = null
        startedAtMs = null
        hasObservedProgress = false
        if (clearResumePoint) lastPlayingWallMs = 0L
    }
}
