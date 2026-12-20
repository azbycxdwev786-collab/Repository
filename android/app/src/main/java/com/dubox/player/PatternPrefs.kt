package com.dubox.player

import android.content.Context
import java.security.MessageDigest

object PatternPrefs {
    private const val PREF_NAME = "dubox_native_locker"
    private const val KEY_PATTERN_SHA = "pattern_sha256"
    private const val KEY_LOCKED_PKGS = "locked_packages"

    fun sha256(raw: String): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(raw.toByteArray(Charsets.UTF_8))
        return bytes.joinToString("") { "%02x".format(it) }
    }

    fun setPatternHash(context: Context, sha256Hex: String) {
        context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_PATTERN_SHA, sha256Hex)
            .apply()
    }

    fun getPatternHash(context: Context): String {
        return context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getString(KEY_PATTERN_SHA, "") ?: ""
    }

    fun verifyPattern(context: Context, patternCode: String): Boolean {
        val stored = getPatternHash(context)
        if (stored.isBlank()) return true
        return sha256(patternCode) == stored
    }

    fun getLockedPackages(context: Context): MutableSet<String> {
        val set = context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getStringSet(KEY_LOCKED_PKGS, emptySet()) ?: emptySet()
        return set.toMutableSet()
    }

    fun setPackageLocked(context: Context, pkg: String, locked: Boolean) {
        val current = getLockedPackages(context)
        if (locked) current.add(pkg) else current.remove(pkg)
        context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .edit()
            .putStringSet(KEY_LOCKED_PKGS, current)
            .apply()
    }

    fun setMerchantSyncConfig(context: Context, url: String, secret: String, enabled: Boolean) {
        context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString("merchant_webhook_url", url)
            .putString("merchant_webhook_secret", secret)
            .putBoolean("merchant_sync_enabled", enabled)
            .apply()
    }

    fun isMerchantSyncEnabled(context: Context): Boolean {
        return context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getBoolean("merchant_sync_enabled", false)
    }

    fun getMerchantWebhookUrl(context: Context): String {
        return context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getString("merchant_webhook_url", "") ?: ""
    }

    fun getMerchantWebhookSecret(context: Context): String {
        return context.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)
            .getString("merchant_webhook_secret", "") ?: ""
    }
}
