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
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URLEncoder

class DuboxAndroidBridge(private val context: Context) {

    private fun vaultDir(mediaType: String): File {
        val root = File(Environment.getExternalStorageDirectory(), ".dubox_vault")
        if (!root.exists()) root.mkdirs()
        val nomedia = File(root, ".nomedia")
        if (!nomedia.exists()) nomedia.createNewFile()
        val sub = File(root, if (mediaType == "picture") "pictures" else "videos")
        if (!sub.exists()) sub.mkdirs()
        val subNomedia = File(sub, ".nomedia")
        if (!subNomedia.exists()) subNomedia.createNewFile()
        return sub
    }

    private fun hasUsageAccess(): Boolean {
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
        return mode == AppOpsManager.MODE_ALLOWED
    }

    private fun hasAllFilesAccess(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Environment.isExternalStorageManager()
        } else {
            true
        }
    }

    @JavascriptInterface
    fun getPermissionStatusJson(): String {
        val obj = JSONObject()
        obj.put("usageAccess", hasUsageAccess())
        obj.put("overlay", Settings.canDrawOverlays(context))
        obj.put("allFiles", hasAllFilesAccess())
        return obj.toString()
    }

    @JavascriptInterface
    fun requestUsageAccessPermission() {
        val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    @JavascriptInterface
    fun requestOverlayPermission() {
        val intent = Intent(
            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
            Uri.parse("package:${context.packageName}")
        ).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    @JavascriptInterface
    fun requestAllFilesPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val intent = Intent(
                Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                Uri.parse("package:${context.packageName}")
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        }
    }

    @JavascriptInterface
    fun syncPatternHash(sha256Hex: String) {
        PatternPrefs.setPatternHash(context, sha256Hex)
    }

    @JavascriptInterface
    fun syncRawPattern(patternCode: String) {
        PatternPrefs.setPatternHash(context, PatternPrefs.sha256(patternCode))
    }

    @JavascriptInterface
    fun getInstalledAppsJson(): String {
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

        val locked = PatternPrefs.getLockedPackages(context)
        val seen = HashSet<String>()
        val items = mutableListOf<JSONObject>()

        for (ri in resolveList) {
            val pkg = ri.activityInfo?.packageName ?: continue
            if (pkg == context.packageName || !seen.add(pkg)) continue
            val label = ri.loadLabel(pm)?.toString() ?: pkg
            val iconB64 = drawableToBase64(ri.loadIcon(pm))
            val obj = JSONObject()
            obj.put("packageName", pkg)
            obj.put("name", label)
            obj.put("iconDataUrl", iconB64)
            obj.put("locked", locked.contains(pkg))
            items.add(obj)
        }

        items.sortBy { it.optString("name").lowercase() }
        val arr = JSONArray()
        items.forEach { arr.put(it) }
        return arr.toString()
    }

    @JavascriptInterface
    fun setAppLocked(packageName: String, locked: Boolean): Boolean {
        PatternPrefs.setPackageLocked(context, packageName, locked)
        AppLockerService.ensureRunning(context)
        return true
    }

    @JavascriptInterface
    fun listGalleryVideosJson(): String {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Video.Media._ID,
            MediaStore.Video.Media.DATA,
            MediaStore.Video.Media.DISPLAY_NAME,
            MediaStore.Video.Media.SIZE,
            MediaStore.Video.Media.DURATION,
            MediaStore.Video.Media.MIME_TYPE
        )
        context.contentResolver.query(
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            "${MediaStore.Video.Media.DATE_ADDED} DESC"
        )?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media._ID)
            val dataIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media.DATA)
            val nameIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media.DISPLAY_NAME)
            val sizeIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media.SIZE)
            val durIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media.DURATION)
            val mimeIdx = cursor.getColumnIndexOrThrow(MediaStore.Video.Media.MIME_TYPE)

            while (cursor.moveToNext()) {
                val path = cursor.getString(dataIdx) ?: continue
                if (path.contains("/.dubox_vault/")) continue
                val id = cursor.getLong(idIdx)
                val obj = JSONObject()
                obj.put("mediaStoreId", id)
                obj.put("path", path)
                obj.put("fileName", cursor.getString(nameIdx) ?: File(path).name)
                obj.put("sizeBytes", cursor.getLong(sizeIdx))
                obj.put("durationSec", cursor.getLong(durIdx) / 1000.0)
                obj.put("mimeType", cursor.getString(mimeIdx) ?: "video/mp4")
                obj.put(
                    "streamUrl",
                    "https://dubox-local.android/media?path=${URLEncoder.encode(path, "UTF-8")}"
                )
                arr.put(obj)
            }
        }
        return arr.toString()
    }

    @JavascriptInterface
    fun listGalleryPicturesJson(): String {
        val arr = JSONArray()
        val projection = arrayOf(
            MediaStore.Images.Media._ID,
            MediaStore.Images.Media.DATA,
            MediaStore.Images.Media.DISPLAY_NAME,
            MediaStore.Images.Media.SIZE,
            MediaStore.Images.Media.MIME_TYPE
        )
        context.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection,
            null,
            null,
            "${MediaStore.Images.Media.DATE_ADDED} DESC"
        )?.use { cursor ->
            val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val dataIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DATA)
            val nameIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME)
            val sizeIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.SIZE)
            val mimeIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.MIME_TYPE)

            while (cursor.moveToNext()) {
                val path = cursor.getString(dataIdx) ?: continue
                if (path.contains("/.dubox_vault/")) continue
                val id = cursor.getLong(idIdx)
                val obj = JSONObject()
                obj.put("mediaStoreId", id)
                obj.put("path", path)
                obj.put("fileName", cursor.getString(nameIdx) ?: File(path).name)
                obj.put("sizeBytes", cursor.getLong(sizeIdx))
                obj.put("mimeType", cursor.getString(mimeIdx) ?: "image/jpeg")
                obj.put(
                    "streamUrl",
                    "https://dubox-local.android/media?path=${URLEncoder.encode(path, "UTF-8")}"
                )
                arr.put(obj)
            }
        }
        return arr.toString()
    }

    @JavascriptInterface
    fun lockMediaFile(originalPath: String, mediaType: String): String {
        val res = JSONObject()
        return try {
            val src = File(originalPath)
            if (!src.exists()) {
                res.put("ok", false)
                res.put("error", "File not found")
                return res.toString()
            }
            val dest = File(vaultDir(mediaType), "${System.currentTimeMillis()}_${src.name}")
            if (!src.renameTo(dest)) {
                src.inputStream().use { input ->
                    dest.outputStream().use { output -> input.copyTo(output) }
                }
                src.delete()
            }
            val uri = if (mediaType == "picture") {
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            } else {
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            }
            context.contentResolver.delete(uri, "${MediaStore.MediaColumns.DATA}=?", arrayOf(originalPath))
            MediaScannerConnection.scanFile(context, arrayOf(originalPath), null, null)

            res.put("ok", true)
            res.put("vaultPath", dest.absolutePath)
            res.put("originalPath", originalPath)
            res.put(
                "streamUrl",
                "https://dubox-local.android/media?path=${URLEncoder.encode(dest.absolutePath, "UTF-8")}"
            )
            res.toString()
        } catch (e: Exception) {
            res.put("ok", false)
            res.put("error", e.message ?: "Lock failed")
            res.toString()
        }
    }

    @JavascriptInterface
    fun unlockMediaFile(vaultPath: String, originalPath: String, mediaType: String): String {
        val res = JSONObject()
        return try {
            val src = File(vaultPath)
            if (!src.exists()) {
                res.put("ok", false)
                res.put("error", "Locked file not found")
                return res.toString()
            }
            val dest = File(originalPath)
            dest.parentFile?.mkdirs()
            if (!src.renameTo(dest)) {
                src.inputStream().use { input ->
                    dest.outputStream().use { output -> input.copyTo(output) }
                }
                src.delete()
            }
            MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), null, null)
            res.put("ok", true)
            res.put("restoredPath", dest.absolutePath)
            res.toString()
        } catch (e: Exception) {
            res.put("ok", false)
            res.put("error", e.message ?: "Unlock failed")
            res.toString()
        }
    }

    @JavascriptInterface
    fun deleteMediaStoreEntry(mediaStoreId: Long, mediaType: String): Boolean {
        return try {
            val base = if (mediaType == "picture") {
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            } else {
                MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            }
            val uri = ContentUris.withAppendedId(base, mediaStoreId)
            context.contentResolver.delete(uri, null, null) > 0
        } catch (_: Exception) {
            false
        }
    }

    @JavascriptInterface
    fun hasNotificationListenerAccess(): Boolean {
        val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: ""
        return flat.contains(context.packageName)
    }

    @JavascriptInterface
    fun requestNotificationListenerPermission() {
        val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    @JavascriptInterface
    fun configureMerchantWebhookSync(webhookUrl: String, webhookSecret: String, enabled: Boolean): Boolean {
        if (enabled && !webhookUrl.startsWith("https://")) return false
        PatternPrefs.setMerchantSyncConfig(context, webhookUrl.trim(), webhookSecret.trim(), enabled)
        return true
    }

    @JavascriptInterface
    fun getMerchantSyncEnabled(): Boolean {
        return PatternPrefs.isMerchantSyncEnabled(context)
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
            bmp.compress(Bitmap.CompressFormat.PNG, 85, baos)
            "data:image/png;base64," + Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP)
        } catch (_: Exception) {
            ""
        }
    }
}
