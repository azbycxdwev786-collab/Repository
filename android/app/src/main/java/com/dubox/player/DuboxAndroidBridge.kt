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
import android.media.MediaScannerConnection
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

class DuboxAndroidBridge(
    private val context: Context,
    private val localServer: LocalMediaServer? = null,
    private val onRequestMediaPermission: (() -> Unit)? = null
) {

    private val prefs = context.getSharedPreferences("dubox_locker_prefs", Context.MODE_PRIVATE)

    @JavascriptInterface
    fun getLocalServerBaseUrl(): String = localServer?.baseUrl ?: ""

    @JavascriptInterface
    fun playNativeVideo(mediaStoreId: Double, path: String, mimeType: String): Boolean {
        return try {
            val uri = if (mediaStoreId > 0) {
                ContentUris.withAppendedId(
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
                    mediaStoreId.toLong()
                )
            } else if (path.isNotBlank()) {
                Uri.fromFile(File(path))
            } else {
                return false
            }
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, if (mimeType.isNotBlank()) mimeType else "video/*")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun declaredPermissions(): Set<String> {
        return try {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(
                    context.packageName,
                    PackageManager.PackageInfoFlags.of(PackageManager.GET_PERMISSIONS.toLong())
                )
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
            }
            info.requestedPermissions?.toSet() ?: emptySet()
        } catch (_: Exception) {
            emptySet()
        }
    }

    @JavascriptInterface
    fun hasMediaPermission(): Boolean {
        return try {
            when {
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> {
                    val hasVideo = context.checkSelfPermission(android.Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
                    val hasImages = context.checkSelfPermission(android.Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
                    val hasSelected = context.checkSelfPermission(android.Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) == PackageManager.PERMISSION_GRANTED
                    hasVideo || hasImages || hasSelected
                }
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> {
                    val hasVideo = context.checkSelfPermission(android.Manifest.permission.READ_MEDIA_VIDEO) == PackageManager.PERMISSION_GRANTED
                    val hasImages = context.checkSelfPermission(android.Manifest.permission.READ_MEDIA_IMAGES) == PackageManager.PERMISSION_GRANTED
                    hasVideo || hasImages
                }
                else -> {
                    context.checkSelfPermission(android.Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
                }
            }
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun requestMediaPermission() {
        onRequestMediaPermission?.invoke()
    }

    @JavascriptInterface
    fun getPermissionStatusJson(): String {
        val declared = declaredPermissions()
        val supportsUsage = declared.contains(android.Manifest.permission.PACKAGE_USAGE_STATS)
        val supportsOverlay = declared.contains(android.Manifest.permission.SYSTEM_ALERT_WINDOW)
        val supportsAllFiles = declared.contains(android.Manifest.permission.MANAGE_EXTERNAL_STORAGE)

        val obj = JSONObject()
        obj.put("usageAccess", if (supportsUsage) hasUsageAccess() else false)
        obj.put("overlay", if (supportsOverlay) Settings.canDrawOverlays(context) else false)
        obj.put(
            "allFiles",
            if (supportsAllFiles) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    Environment.isExternalStorageManager()
                } else {
                    true
                }
            } else {
                false
            }
        )
        obj.put("mediaAccess", hasMediaPermission())
        obj.put("supportsUsageAccess", supportsUsage)
        obj.put("supportsOverlay", supportsOverlay)
        obj.put("supportsAllFiles", supportsAllFiles)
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
        PatternPrefs.setPatternHash(context, sha256Hex)
    }

    @JavascriptInterface
    fun syncRawPattern(patternCode: String) {
        prefs.edit().putString("pattern_raw", patternCode).apply()
        if (patternCode.isNotBlank()) {
            PatternPrefs.setPatternHash(context, PatternPrefs.sha256(patternCode))
        }
    }

    @JavascriptInterface
    fun getInstalledAppsJson(): String {
        val arr = JSONArray()
        val lockedSet = PatternPrefs.getLockedPackages(context)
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
        PatternPrefs.setPackageLocked(context, packageName, locked)
        val declared = declaredPermissions()
        if (declared.contains(android.Manifest.permission.PACKAGE_USAGE_STATS)) {
            try {
                AppLockerService.ensureRunning(context)
            } catch (_: Exception) {
                // ignore if foreground service permission isn't ready yet
            }
        }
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
            if (!src.exists()) return JSONObject().put("ok", false).toString()
            val vaultDir = File(context.filesDir, "vault/$mediaType").apply { mkdirs() }
            val dst = File(vaultDir, "${System.currentTimeMillis()}_${src.name}")
            src.copyTo(dst, overwrite = true)
            if (dst.exists() && dst.length() == src.length()) {
                val deleted = src.delete()
                if (deleted) {
                    try {
                        val baseUri = if (mediaType == "video") {
                            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                        } else {
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                        }
                        context.contentResolver.delete(
                            baseUri,
                            "${MediaStore.MediaColumns.DATA} = ?",
                            arrayOf(originalPath)
                        )
                    } catch (_: Exception) {
                        // ignore
                    }
                    try {
                        MediaScannerConnection.scanFile(context, arrayOf(originalPath), null, null)
                    } catch (_: Exception) {
                        // ignore
                    }
                }
                val encodedPath = java.net.URLEncoder.encode(dst.absolutePath, "UTF-8")
                val base = localServer?.baseUrl?.takeIf { it.isNotEmpty() } ?: "https://dubox-local.android"
                JSONObject()
                    .put("ok", true)
                    .put("deletedOriginal", deleted)
                    .put("vaultPath", dst.absolutePath)
                    .put("streamUrl", "$base/media?path=$encodedPath")
                    .toString()
            } else {
                JSONObject().put("ok", false).toString()
            }
        } catch (_: Exception) {
            JSONObject().put("ok", false).toString()
        }
    }

    @JavascriptInterface
    fun unlockMediaFile(vaultPath: String, originalPath: String, mediaType: String): String {
        return try {
            val src = File(vaultPath)
            if (!src.exists()) return JSONObject().put("ok", false).toString()
            val dst = File(originalPath)
            dst.parentFile?.mkdirs()
            src.copyTo(dst, overwrite = true)
            if (dst.exists() && dst.length() == src.length()) {
                src.delete()
                try {
                    MediaScannerConnection.scanFile(context, arrayOf(dst.absolutePath), null, null)
                } catch (_: Exception) {
                    // ignore
                }
                JSONObject()
                    .put("ok", true)
                    .put("restoredPath", dst.absolutePath)
                    .toString()
            } else {
                JSONObject().put("ok", false).toString()
            }
        } catch (_: Exception) {
            JSONObject().put("ok", false).toString()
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
                MediaStore.Video.Media.WIDTH,
                MediaStore.Video.Media.HEIGHT,
                MediaStore.Video.Media.DATA
            )
        } else {
            arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.SIZE,
                MediaStore.Images.Media.MIME_TYPE,
                MediaStore.Images.Media.WIDTH,
                MediaStore.Images.Media.HEIGHT,
                MediaStore.Images.Media.DATA
            )
        }
        try {
            val sortOrder = "${MediaStore.MediaColumns.DATE_ADDED} DESC"
            val cursor = try {
                context.contentResolver.query(uri, projection, null, null, sortOrder)
            } catch (_: Exception) {
                context.contentResolver.query(uri, projection, null, null, null)
            }
            cursor?.use { c ->
                val idIdx = c.getColumnIndex(MediaStore.MediaColumns._ID)
                val nameIdx = c.getColumnIndex(MediaStore.MediaColumns.DISPLAY_NAME)
                val sizeIdx = c.getColumnIndex(MediaStore.MediaColumns.SIZE)
                val mimeIdx = c.getColumnIndex(MediaStore.MediaColumns.MIME_TYPE)
                val dataIdx = c.getColumnIndex(MediaStore.MediaColumns.DATA)
                val widthIdx = c.getColumnIndex(MediaStore.MediaColumns.WIDTH)
                val heightIdx = c.getColumnIndex(MediaStore.MediaColumns.HEIGHT)
                val durIdx = if (isVideo) c.getColumnIndex(MediaStore.Video.Media.DURATION) else -1
                if (idIdx < 0) return arr.toString()
                var count = 0
                val typeParam = if (isVideo) "video" else "image"
                while (c.moveToNext() && count < 2000) {
                    val id = c.getLong(idIdx)
                    val path = if (dataIdx >= 0 && !c.isNull(dataIdx)) (c.getString(dataIdx) ?: "") else ""
                    if (path.contains("/.dubox_vault/")) continue
                    val sizeBytes = if (sizeIdx >= 0 && !c.isNull(sizeIdx)) c.getLong(sizeIdx) else 0L
                    val fileName = if (nameIdx >= 0 && !c.isNull(nameIdx)) (c.getString(nameIdx) ?: "media") else "media"
                    val mime = if (mimeIdx >= 0 && !c.isNull(mimeIdx)) {
                        c.getString(mimeIdx) ?: (if (isVideo) "video/mp4" else "image/jpeg")
                    } else {
                        if (isVideo) "video/mp4" else "image/jpeg"
                    }
                    val width = if (widthIdx >= 0 && !c.isNull(widthIdx)) c.getInt(widthIdx) else 0
                    val height = if (heightIdx >= 0 && !c.isNull(heightIdx)) c.getInt(heightIdx) else 0
                    val o = JSONObject()
                    o.put("mediaStoreId", id)
                    o.put("path", path)
                    o.put("fileName", fileName)
                    o.put("sizeBytes", sizeBytes)
                    if (width > 0) o.put("width", width)
                    if (height > 0) o.put("height", height)
                    if (durIdx >= 0 && !c.isNull(durIdx)) o.put("durationSec", c.getLong(durIdx) / 1000.0)
                    o.put("mimeType", mime)
                    val base = localServer?.baseUrl?.takeIf { it.isNotEmpty() } ?: "https://dubox-local.android"
                    o.put("streamUrl", "$base/media?id=$id&type=$typeParam")
                    o.put("thumbUrl", "$base/thumb?id=$id&type=$typeParam")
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
