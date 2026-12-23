package com.dubox.player

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.DownloadManager
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Size
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.MimeTypeMap
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.URLDecoder

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var localServer: LocalMediaServer
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        if (result.resultCode != Activity.RESULT_OK || result.data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data
        val uris = mutableListOf<Uri>()
        data?.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { uris.add(it) }
            }
        } ?: data?.data?.let { uris.add(it) }
        callback.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
    }

    private val permissionsLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        if (this::webView.isInitialized) {
            webView.post {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new Event('dubox-gallery-permission-granted'));",
                    null
                )
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        setContentView(webView)

        localServer = LocalMediaServer(this).apply { start() }

        requestRuntimePermissionsIfNeeded()

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            cacheMode = WebSettings.LOAD_NO_CACHE
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString DuboxPlayerAndroid/1.5"
        }
        webView.clearCache(false)

        webView.addJavascriptInterface(
            DuboxAndroidBridge(this, localServer) {
                runOnUiThread {
                    requestRuntimePermissionsInteractive()
                }
            },
            "DuboxAndroidLocker"
        )

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?
            ): WebResourceResponse? {
                val url = request?.url ?: return super.shouldInterceptRequest(view, request)
                if (url.host == "dubox-local.android") {
                    if (url.path == "/media") {
                        return serveLocalMediaRequest(url, request)
                    }
                    if (url.path == "/thumb") {
                        return serveLocalThumbRequest(url)
                    }
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url?.toString() ?: return false
                return if (url.startsWith("http://") || url.startsWith("https://")) {
                    false
                } else {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Exception) {
                        // ignore unsupported scheme
                    }
                    true
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                view?.evaluateJavascript(
                    "window.dispatchEvent(new Event('dubox-gallery-permission-granted'));",
                    null
                )
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest?) {
                request?.grant(request.resources)
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return try {
                    val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("video/*", "image/*", "audio/*"))
                    }
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }
        }

        webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            try {
                if (url.startsWith("blob:") || url.startsWith("data:")) {
                    Toast.makeText(this, "Saving inside app storage...", Toast.LENGTH_SHORT).show()
                    return@DownloadListener
                }
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimetype)
                val dmReq = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimetype)
                    addRequestHeader("User-Agent", userAgent)
                    setDescription("Downloading via Dubox Player")
                    setTitle(fileName)
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(dmReq)
                Toast.makeText(this, "Downloading $fileName...", Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                Toast.makeText(this, "Download failed: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        })

        webView.loadUrl(BuildConfig.DUBOX_WEB_URL)
    }

    private fun requiredMediaPermissions(): List<String> {
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> listOf(
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_AUDIO,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
            )
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> listOf(
                Manifest.permission.READ_MEDIA_VIDEO,
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_AUDIO
            )
            else -> listOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }

    private fun requestRuntimePermissionsIfNeeded() {
        val needed = mutableListOf<String>()
        needed.addAll(requiredMediaPermissions())
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        needed.add(Manifest.permission.RECORD_AUDIO)

        val missing = needed.filter { perm ->
            ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            permissionsLauncher.launch(missing.toTypedArray())
        }
    }

    private fun requestRuntimePermissionsInteractive() {
        val missing = requiredMediaPermissions().filter { perm ->
            ContextCompat.checkSelfPermission(this, perm) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            if (this::webView.isInitialized) {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new Event('dubox-gallery-permission-granted'));",
                    null
                )
            }
            return
        }
        val canPrompt = missing.any { perm -> shouldShowRequestPermissionRationale(perm) }
        val requestedBefore = getSharedPreferences("dubox_locker_prefs", Context.MODE_PRIVATE)
            .getBoolean("asked_media_perms", false)
        getSharedPreferences("dubox_locker_prefs", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("asked_media_perms", true)
            .apply()

        if (!requestedBefore || canPrompt) {
            permissionsLauncher.launch(missing.toTypedArray())
        } else {
            // User previously chose "Don't ask again" — open app permissions settings directly
            try {
                val intent = Intent(
                    android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                startActivity(intent)
                Toast.makeText(
                    this,
                    "Permissions -> Photos and videos -> Allow all",
                    Toast.LENGTH_LONG
                ).show()
            } catch (_: Exception) {
                permissionsLauncher.launch(missing.toTypedArray())
            }
        }
    }

    override fun onResume() {
        super.onResume()
        if (this::webView.isInitialized) {
            webView.post {
                webView.evaluateJavascript(
                    "window.dispatchEvent(new Event('dubox-gallery-permission-granted'));",
                    null
                )
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        if (this::localServer.isInitialized) {
            localServer.stop()
        }
        if (this::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }

    private fun serveLocalMediaRequest(
        url: Uri,
        request: WebResourceRequest
    ): WebResourceResponse? {
        return try {
            val idParam = url.getQueryParameter("id")?.toLongOrNull()
            val typeParam = url.getQueryParameter("type") ?: "video"
            val pathParam = url.getQueryParameter("path")
            val rangeHeader = request.requestHeaders?.entries
                ?.firstOrNull { it.key.equals("Range", ignoreCase = true) }?.value

            var mime: String
            var totalLen: Long
            var stream: InputStream

            if (idParam != null) {
                val baseUri = if (typeParam == "image") {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                } else {
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                }
                val contentUri = ContentUris.withAppendedId(baseUri, idParam)
                mime = contentResolver.getType(contentUri)
                    ?: if (typeParam == "image") "image/jpeg" else "video/mp4"
                val afd = contentResolver.openAssetFileDescriptor(contentUri, "r") ?: return null
                totalLen = if (afd.length > 0L) afd.length else queryContentLength(contentUri)
                val rawIn = afd.createInputStream()
                if (totalLen <= 0L) {
                    val headers = mapOf(
                        "Access-Control-Allow-Origin" to "*",
                        "Accept-Ranges" to "bytes"
                    )
                    return WebResourceResponse(mime, null, 200, "OK", headers, rawIn)
                }
                stream = rawIn
            } else if (!pathParam.isNullOrBlank()) {
                val filePath = URLDecoder.decode(pathParam, "UTF-8")
                val file = File(filePath)
                if (!file.exists() || !file.canRead()) return null
                val ext = file.extension.lowercase()
                mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                    ?: if (ext in listOf("jpg", "jpeg", "png", "webp")) "image/jpeg" else "video/mp4"
                totalLen = file.length()
                stream = FileInputStream(file)
            } else {
                return null
            }

            if (rangeHeader != null && rangeHeader.startsWith("bytes=")) {
                val spec = rangeHeader.removePrefix("bytes=").substringBefore(",").trim()
                val startStr = spec.substringBefore("-")
                val endStr = spec.substringAfter("-", "")
                val start = startStr.toLongOrNull() ?: 0L
                val end = if (endStr.isNotEmpty()) {
                    (endStr.toLongOrNull() ?: (totalLen - 1)).coerceAtMost(totalLen - 1)
                } else {
                    totalLen - 1
                }
                if (start in 0..end && start < totalLen) {
                    if (stream is FileInputStream) {
                        try {
                            stream.channel.position(start)
                        } catch (_: Exception) {
                            var remainingToSkip = start
                            while (remainingToSkip > 0) {
                                val skipped = stream.skip(remainingToSkip)
                                if (skipped <= 0) break
                                remainingToSkip -= skipped
                            }
                        }
                    }
                    val contentLen = end - start + 1
                    val bounded = BoundedInputStream(stream, contentLen)
                    val headers = mapOf(
                        "Access-Control-Allow-Origin" to "*",
                        "Access-Control-Expose-Headers" to "Content-Length, Content-Range, Accept-Ranges",
                        "Accept-Ranges" to "bytes",
                        "Content-Range" to "bytes $start-$end/$totalLen",
                        "Content-Length" to contentLen.toString()
                    )
                    return WebResourceResponse(mime, null, 206, "Partial Content", headers, bounded)
                }
            }

            val headers = mapOf(
                "Access-Control-Allow-Origin" to "*",
                "Access-Control-Expose-Headers" to "Content-Length, Content-Range, Accept-Ranges",
                "Accept-Ranges" to "bytes",
                "Content-Length" to totalLen.toString()
            )
            WebResourceResponse(mime, null, 200, "OK", headers, stream)
        } catch (_: Exception) {
            null
        }
    }

    private class BoundedInputStream(
        private val delegate: InputStream,
        private var remaining: Long
    ) : InputStream() {
        override fun read(): Int {
            if (remaining <= 0) return -1
            val b = delegate.read()
            if (b >= 0) remaining--
            return b
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (remaining <= 0) return -1
            val toRead = len.toLong().coerceAtMost(remaining).toInt()
            val n = delegate.read(b, off, toRead)
            if (n > 0) remaining -= n
            return n
        }

        override fun close() {
            delegate.close()
        }
    }

    private fun queryContentLength(uri: Uri): Long {
        return try {
            contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (idx >= 0 && !c.isNull(idx)) c.getLong(idx) else -1L
                } else -1L
            } ?: -1L
        } catch (_: Exception) {
            -1L
        }
    }

    private fun serveLocalThumbRequest(url: Uri): WebResourceResponse? {
        return try {
            val idParam = url.getQueryParameter("id")?.toLongOrNull() ?: return null
            val typeParam = url.getQueryParameter("type") ?: "video"
            val bytes = localServer.getThumbnailBytes(idParam, typeParam) ?: return null
            val headers = mapOf(
                "Access-Control-Allow-Origin" to "*",
                "Cache-Control" to "public, max-age=86400",
                "Content-Length" to bytes.size.toString()
            )
            WebResourceResponse("image/jpeg", null, 200, "OK", headers, ByteArrayInputStream(bytes))
        } catch (_: Exception) {
            null
        }
    }
}
