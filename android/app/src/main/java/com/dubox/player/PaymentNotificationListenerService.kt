package com.dubox.player

import android.app.Notification
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class PaymentNotificationListenerService : NotificationListenerService() {

    private val executor = Executors.newSingleThreadExecutor()

    private val allowedPackages = setOf(
        "pk.com.telenor.phoenix",           // EasyPaisa
        "com.techlogix.mobilinkcustomer",   // JazzCash
        "com.sadapay.app",                  // SadaPay
        "com.nayapay.app",                  // NayaPay
        "com.meezanbank.app",               // Meezan Bank
        "com.hbl.android.hblmobilebanking", // HBL
        "com.ubl.ubldigital",               // UBL
        "com.bankalfalah.alfa",             // Alfa / Bank Alfalah
        "com.google.android.apps.messaging",// Google Messages (3737/8558 SMS)
        "com.samsung.android.messaging",    // Samsung Messages
        "com.android.mms"                   // Stock Android SMS
    )

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val pkg = sbn?.packageName ?: return
        if (!PatternPrefs.isMerchantSyncEnabled(this)) return
        if (!allowedPackages.contains(pkg)) return

        val extras = sbn.notification?.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() ?: ""
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() ?: ""
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString() ?: ""
        val combined = listOf(title, bigText.ifBlank { text }).filter { it.isNotBlank() }.joinToString(" - ")
        if (combined.isBlank()) return

        val lower = combined.lowercase()
        val looksLikeReceivedCredit =
            (lower.contains("received") || lower.contains("credited") || lower.contains("cr ") || lower.contains("deposited")) &&
                (lower.contains("rs") || lower.contains("pkr")) &&
                (lower.contains("tid") || lower.contains("trx") || lower.contains("ref") || Regex("\\b\\d{8,20}\\b").containsMatchIn(lower))
        if (!looksLikeReceivedCredit) return

        val webhookUrl = PatternPrefs.getMerchantWebhookUrl(this)
        val webhookSecret = PatternPrefs.getMerchantWebhookSecret(this)
        if (!webhookUrl.startsWith("https://") || webhookSecret.isBlank()) return

        executor.execute {
            try {
                val conn = (URL(webhookUrl).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 8000
                    readTimeout = 8000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("x-webhook-secret", webhookSecret)
                }
                val payload = JSONObject().apply {
                    put("smsText", combined)
                    put(
                        "method",
                        when {
                            lower.contains("easypaisa") || pkg == "pk.com.telenor.phoenix" -> "easypaisa"
                            lower.contains("jazzcash") || pkg == "com.techlogix.mobilinkcustomer" -> "jazzcash"
                            else -> "bank"
                        }
                    )
                }
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                    writer.write(payload.toString())
                }
                conn.responseCode
                conn.disconnect()
            } catch (_: Exception) {
                // Ignore transient network errors cleanly
            }
        }
    }
}
