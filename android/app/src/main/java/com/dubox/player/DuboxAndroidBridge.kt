package com.dubox.player

import android.app.AppOpsManager
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Process
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

class DuboxAndroidBridge(private val context: Context) {

    private val prefs = context.getSharedPreferences("dubox_locker_prefs", Context.MODE_PRIVATE)

    @JavascriptInterface
    fun getPermissionStatusJson(): String {
        val obj = JSONObject()
        obj.put("usageAccess", hasUsageAccess())
        obj.put("overlay", Settings.canDrawOverlays(context))
        obj.put(
            "allFiles",
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                Environment.isExternalStorageManager()
            } else {
                true
            }
        )
        return obj.toString()
    }

    @JavascriptInterface
    fun requestUsageAccessPermission() {
        val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        safeStart(intent)
    }

    @JavascriptInterface
    fun requestOverlayPermission() {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}")
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        safeStart(intent)
    }

    @JavascriptInterface
    fun requestAllFilesPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val intent = Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            safeStart(intent)
        }
    }

    @JavascriptInterface
    fun syncPatternHash(sha256Hex: String) {
        prefs.edit().putString("pattern_hash", sha256Hex).apply()
    }

    @JavascriptInterface
    fun syncRawPattern(patternCode: String) {
        prefs.edit().putString("pattern_raw", patternCode).apply()
    }

    @JavascriptInterface
    fun getInstalledAppsJson(): String {
        val arr = JSONArray()
        val lockedSet = prefs.getStringSet("locked_pkgs", emptySet()) ?: emptySet()
        try {
            val pm = context.packageManager
            val launcherIntent = Intent(Intent.ACTION_MAIN, null).apply {
                addCategory(Intent.CATEGORY_LAUNCHER)
            }
            val resolveList = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(launcherIntent, PackageManager.ResolveInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(launcherIntent, 0)
            }
            val seen = HashSet<String>()
            val items = mutableListOf<JSONObject>()
            for (ri in resolveList) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (pkg == context.packageName || !seen.add(pkg)) continue
                val label = ri.loadLabel(pm)?.toString() ?: pkg
                val o = JSONObject()
                o.put("packageName", pkg)
                o.put("name", label)
                o.put("iconDataUrl", drawableToBase64(ri.loadIcon(pm)))
                o.put("locked", lockedSet.contains(pkg))
                items.add(o)
            }
            items.sortBy { it.optString("name").lowercase() }
            items.forEach { arr.put(it) }
        } catch (_: Exception) {
            // ignore
        }
        return arr.toString()
    }

    private fun drawableToBase64(drawable: Drawable): String {
        return try {
            val bmp = if (drawable is BitmapDrawable && drawable.bitmap != null) {
                Bitmap.createScaledBitmap(drawable.bitmap, 72, 72, true)
            } else {
                val created = Bitmap.createBitmap(72, 72, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(created)
                drawable.setBounds(0, 0, canvas.width, canvas.height)
                drawable.draw(canvas)
                created
            }
            val baos = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 82, baos)
            "data:image/png;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun setAppLocked(packageName: String, locked: Boolean): Boolean {
        val next = (prefs.getStringSet("locked_pkgs", emptySet()) ?: emptySet()).toMutableSet()
        if (locked) next.add(packageName) else next.remove(packageName)
        prefs.edit().putStringSet("locked_pkgs", next).apply()
        return true
    }

    @JavascriptInterface
    fun listGalleryVideosJson(): String = listMedia(true)

    @JavascriptInterface
    fun listGalleryPicturesJson(): String = listMedia(false)

    @JavascriptInterface
    fun lockMediaFile(originalPath: String, mediaType: String): String {
        return try {
            val src = File(originalPath)
            if (!src.exists()) return ""
            val vaultDir = File(context.filesDir, "vault/$mediaType").apply { mkdirs() }
            val dst = File(vaultDir, "${System.currentTimeMillis()}_${src.name}")
            src.copyTo(dst, overwrite = true)
            if (dst.exists() && dst.length() == src.length()) {
                src.delete()
                dst.absolutePath
            } else {
                ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun unlockMediaFile(vaultPath: String, originalPath: String, mediaType: String): String {
        return try {
            val src = File(vaultPath)
            if (!src.exists()) return ""
            val dst = File(originalPath)
            dst.parentFile?.mkdirs()
            src.copyTo(dst, overwrite = true)
            if (dst.exists() && dst.length() == src.length()) {
                src.delete()
                dst.absolutePath
            } else {
                ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    @JavascriptInterface
    fun deleteMediaStoreEntry(mediaStoreId: Double, mediaType: String): Boolean {
        return try {
            val baseUri = if (mediaType == "video") {
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            } else {
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            }
            val uri = ContentUris.withAppendedId(baseUri, mediaStoreId.toLong())
            context.contentResolver.delete(uri, null, null) > 0
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun hasNotificationListenerAccess(): Boolean {
        return NotificationManagerCompat.getEnabledListenerPackages(context)
            .contains(context.packageName)
    }

    @JavascriptInterface
    fun requestNotificationListenerPermission() {
        val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        safeStart(intent)
    }

    @JavascriptInterface
    fun configureMerchantWebhookSync(webhookUrl: String, webhookSecret: String, enabled: Boolean): Boolean {
        prefs.edit()
            .putString("merchant_webhook_url", webhookUrl)
            .putString("merchant_webhook_secret", webhookSecret)
            .putBoolean("merchant_sync_enabled", enabled)
            .apply()
        return true
    }

    @JavascriptInterface
    fun getMerchantSyncEnabled(): Boolean {
        return prefs.getBoolean("merchant_sync_enabled", false)
    }

    private fun listMedia(isVideo: Boolean): String {
        val arr = JSONArray()
        val uri = if (isVideo) {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        }
        val projection = if (isVideo) {
            arrayOf(
                MediaStore.Video.Media._ID,
                MediaStore.Video.Media.DISPLAY_NAME,
                MediaStore.Video.Media.SIZE,
                MediaStore.Video.Media.MIME_TYPE,
                MediaStore.Video.Media.DURATION,
                MediaStore.Video.Media.DATA
            )
        } else {
            arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.SIZE,
                MediaStore.Images.Media.MIME_TYPE,
                MediaStore.Images.Media.DATA
            )
        }
        try {
            val sortOrder = "${MediaStore.MediaColumns.DATE_ADDED} DESC"
            context.contentResolver.query(uri, projection, null, null, sortOrder)?.use { c ->
                val idIdx = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
                val nameIdx = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeIdx = c.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
                val mimeIdx = c.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)
                val dataIdx = c.getColumnIndex(MediaStore.MediaColumns.DATA)
                val durIdx = if (isVideo) c.getColumnIndex(MediaStore.Video.Media.DURATION) else -1
                var count = 0
                val typeParam = if (isVideo) "video" else "image"
                while (c.moveToNext() && count < 2000) {
                    val id = c.getLong(idIdx)
                    val path = if (dataIdx >= 0) (c.getString(dataIdx) ?: "") else ""
                    if (path.contains("/.dubox_vault/")) continue
                    val sizeBytes = c.getLong(sizeIdx)
                    if (sizeBytes <= 0L) continue
                    val o = JSONObject()
                    o.put("mediaStoreId", id)
                    o.put("path", path)
                    o.put("fileName", c.getString(nameIdx) ?: "media")
                    o.put("sizeBytes", sizeBytes)
                    if (durIdx >= 0) o.put("durationSec", c.getLong(durIdx) / 1000.0)
                    o.put("mimeType", c.getString(mimeIdx) ?: (if (isVideo) "video/mp4" else "image/jpeg"))
                    o.put("streamUrl", "https://dubox-local.android/media?id=$id&type=$typeParam")
                    o.put("thumbUrl", "https://dubox-local.android/thumb?id=$id&type=$typeParam")
                    arr.put(o)
                    count++
                }
            }
        } catch (_: Exception) {
            // ignore permission denial
        }
        return arr.toString()
    }

    private fun hasUsageAccess(): Boolean {
        return try {
            val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                appOps.unsafeCheckOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.packageName
                )
            } else {
                @Suppress("DEPRECATION")
                appOps.checkOpNoThrow(
                    AppOpsManager.OPSTR_GET_USAGE_STATS,
                    Process.myUid(),
                    context.packageName
                )
            }
            mode == AppOpsManager.MODE_ALLOWED
        } catch (_: Exception) {
            false
        }
    }

    private fun safeStart(intent: Intent) {
        try {
            context.startActivity(intent)
        } catch (_: Exception) {
            // ignore
        }
    }
}
