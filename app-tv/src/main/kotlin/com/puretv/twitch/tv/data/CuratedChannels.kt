package com.puretv.twitch.tv.data

import com.puretv.twitch.core.model.StreamInfo

/**
 * Curated Home recommendations and Home-screen channel blocklist shared with
 * the LG webOS build (BlissVibes fork).
 */
object CuratedChannels {
    /** Channels that must never appear anywhere on Home, even if top on Twitch. */
    val HOME_BLOCKED: Set<String> = setOf("zackrawrr", "keemstar")

    /** Built-in recommended / default-follow channels shown when live. */
    val CURATED_LOGINS: List<String> = listOf(
        "hasanabi", "willneff", "pokelawls", "jerma985", "enemycharlie", "carolinekwan",
        "qtcinderella", "maya", "ariathome", "thestockguy", "cringechin", "cyr",
        "northernlion", "xqc", "timthetatman", "caseoh_", "michaelreeves", "ludwig",
        "squeex", "valkyrae", "fanfan", "fuslie", "vanillamace", "centralcommittee",
        "austinshow", "jynxzi", "tfue", "illojuan", "supertf", "paymoneywubby",
        "cohhcarnage", "extraemily", "blau", "myth", "botezlive", "peachjars",
        "shroud", "summit1g", "meesterkeem",
    )

    fun isBlockedOnHome(login: String?): Boolean =
        !login.isNullOrBlank() && login.lowercase() in HOME_BLOCKED

    /** Drops blocked channels and any login already present in [alreadyShown], recording kept logins. */
    fun filterForHome(streams: List<StreamInfo>, alreadyShown: MutableSet<String>? = null): List<StreamInfo> =
        streams.filter { stream ->
            val key = stream.userLogin.lowercase()
            if (key in HOME_BLOCKED) return@filter false
            if (alreadyShown != null && !alreadyShown.add(key)) return@filter false
            true
        }
}
