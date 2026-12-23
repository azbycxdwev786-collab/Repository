package com.dubox.player

import android.content.ContentUris
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.LruCache
import android.util.Size
import android.webkit.MimeTypeMap
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/**
 * Lightweight loopback-only HTTP/1.1 server (127.0.0.1:<free port>) for Dubox Player.
 * Replaces fragile WebView shouldInterceptRequest streaming for <video> and <img>,
 * enabling instant hardware-decoded playback, true O(1) FileChannel Range/206 seeking,
 * and cached thumbnails with zero uploads or conversion.
 */
class LocalMediaServer(private val context: Context) {

    @Volatile
    private var running = false
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private var pool: ExecutorService? = null

    @Volatile
    var port: Int = 0
        private set

    val baseUrl: String
        get() = if (port > 0) "http://127.0.0.1:$port" else ""

    private val thumbCache = object : LruCache<String, ByteArray>(8 * 1024 * 1024) {
        override fun sizeOf(key: String, value: ByteArray): Int = value.size
    }

    fun start() {
        if (running && port > 0) return
        try {
            val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
            serverSocket = socket
            port = socket.localPort
            running = true
            val executor = Executors.newCachedThreadPool()
            pool = executor
            acceptThread = Thread({
                while (running) {
                    try {
                        val client = socket.accept()
                        executor.execute { handleClient(client) }
                    } catch (_: Exception) {
                        if (!running) break
                    }
                }
            }, "DuboxLocalMediaServer").apply {
                isDaemon = true
                start()
            }
        } catch (_: Exception) {
            running = false
            port = 0
        }
    }

    fun stop() {
        running = false
        try {
            serverSocket?.close()
        } catch (_: Exception) {
            // ignore
        }
        serverSocket = null
        try {
            pool?.shutdownNow()
        } catch (_: Exception) {
            // ignore
        }
        pool = null
        port = 0
    }

    private fun handleClient(socket: Socket) {
        try {
            socket.soTimeout = 30_000
            socket.tcpNoDelay = true
            val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
            val requestLine = reader.readLine() ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase()
            val rawTarget = parts[1]

            val headers = mutableMapOf<String, String>()
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase()] =
                        line.substring(colon + 1).trim()
                }
            }

            val out = BufferedOutputStream(socket.getOutputStream(), 64 * 1024)

            if (method == "OPTIONS") {
                writeHeaders(
                    out,
                    status = "204 No Content",
                    contentType = "text/plain",
                    contentLength = 0L,
                    extraHeaders = emptyMap()
                )
                out.flush()
                return
            }

            val uri = Uri.parse("http://127.0.0.1$rawTarget")
            when (uri.path) {
                "/media" -> serveMedia(out, uri, headers["range"], isHead = method == "HEAD")
                "/thumb" -> serveThumb(out, uri, isHead = method == "HEAD")
                "/ping" -> {
                    val body = "ok".toByteArray(Charsets.UTF_8)
                    writeHeaders(out, "200 OK", "text/plain", body.size.toLong(), emptyMap())
                    if (method != "HEAD") out.write(body)
                    out.flush()
                }
                else -> {
                    val body = "Not Found".toByteArray(Charsets.UTF_8)
                    writeHeaders(out, "404 Not Found", "text/plain", body.size.toLong(), emptyMap())
                    if (method != "HEAD") out.write(body)
                    out.flush()
                }
            }
        } catch (_: Exception) {
            // Client closed connection or aborted seek — normal for video scrubbing
        } finally {
            try {
                socket.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun serveMedia(
        out: BufferedOutputStream,
        uri: Uri,
        rangeHeader: String?,
        isHead: Boolean
    ) {
        val idParam = uri.getQueryParameter("id")?.toLongOrNull()
        val typeParam = uri.getQueryParameter("type") ?: "video"
        val pathParam = uri.getQueryParameter("path")

        val resolver = context.contentResolver
        var afdToClose: android.content.res.AssetFileDescriptor? = null
        var streamToClose: InputStream? = null

        try {
            val mime: String
            val totalLen: Long
            val fis: FileInputStream?
            val rawIn: InputStream

            if (idParam != null) {
                val baseUri = if (typeParam == "image") {
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                } else {
                    MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                }
                val contentUri = ContentUris.withAppendedId(baseUri, idParam)
                mime = resolveMime(contentUri, typeParam)
                val afd = resolver.openAssetFileDescriptor(contentUri, "r")
                if (afd == null) {
                    writeNotFound(out)
                    return
                }
                afdToClose = afd
                totalLen = when {
                    afd.length > 0L -> afd.length
                    afd.parcelFileDescriptor.statSize > 0L -> afd.parcelFileDescriptor.statSize
                    else -> queryContentLength(contentUri)
                }
                val created = afd.createInputStream()
                fis = created
                rawIn = created
            } else if (!pathParam.isNullOrBlank()) {
                val decoded = URLDecoder.decode(pathParam, "UTF-8")
                val file = File(decoded)
                if (!file.exists() || !file.canRead()) {
                    writeNotFound(out)
                    return
                }
                mime = resolveMimeFromPath(file)
                totalLen = file.length()
                val created = FileInputStream(file)
                fis = created
                rawIn = created
            } else {
                writeNotFound(out)
                return
            }
            streamToClose = rawIn

            var start = 0L
            var end = if (totalLen > 0L) totalLen - 1 else -1L
            var isPartial = false

            if (!rangeHeader.isNullOrBlank() && rangeHeader.startsWith("bytes=") && totalLen > 0L) {
                val spec = rangeHeader.removePrefix("bytes=").substringBefore(",").trim()
                val dash = spec.indexOf('-')
                if (dash >= 0) {
                    val startStr = spec.substring(0, dash).trim()
                    val endStr = spec.substring(dash + 1).trim()
                    if (startStr.isEmpty() && endStr.isNotEmpty()) {
                        val suffix = endStr.toLongOrNull() ?: 0L
                        start = (totalLen - suffix).coerceAtLeast(0L)
                        end = totalLen - 1
                        isPartial = true
                    } else if (startStr.isNotEmpty()) {
                        start = startStr.toLongOrNull() ?: 0L
                        end = if (endStr.isNotEmpty()) {
                            (endStr.toLongOrNull() ?: (totalLen - 1)).coerceAtMost(totalLen - 1)
                        } else {
                            totalLen - 1
                        }
                        if (start >= totalLen || start > end) {
                            writeHeaders(
                                out,
                                status = "416 Range Not Satisfiable",
                                contentType = "text/plain",
                                contentLength = 0L,
                                extraHeaders = mapOf("Content-Range" to "bytes */$totalLen")
                            )
                            out.flush()
                            return
                        }
                        isPartial = true
                    }
                }
            }

            if (isPartial && totalLen > 0L) {
                val contentLen = end - start + 1
                writeHeaders(
                    out,
                    status = "206 Partial Content",
                    contentType = mime,
                    contentLength = contentLen,
                    extraHeaders = mapOf(
                        "Accept-Ranges" to "bytes",
                        "Content-Range" to "bytes $start-$end/$totalLen"
                    )
                )
                out.flush()
                if (!isHead) {
                    seekStream(fis, rawIn, start)
                    copyBytes(rawIn, out, contentLen)
                    out.flush()
                }
            } else {
                writeHeaders(
                    out,
                    status = "200 OK",
                    contentType = mime,
                    contentLength = if (totalLen > 0L) totalLen else -1L,
                    extraHeaders = mapOf("Accept-Ranges" to "bytes")
                )
                out.flush()
                if (!isHead) {
                    copyBytes(rawIn, out, if (totalLen > 0L) totalLen else Long.MAX_VALUE)
                    out.flush()
                }
            }
        } finally {
            try {
                streamToClose?.close()
            } catch (_: Exception) {
                // ignore
            }
            try {
                afdToClose?.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun seekStream(fis: FileInputStream?, rawIn: InputStream, offset: Long) {
        if (offset <= 0L) return
        if (fis != null) {
            try {
                fis.channel.position(offset)
                return
            } catch (_: Exception) {
                // fall back to sequential skip
            }
        }
        var remaining = offset
        val skipBuf = ByteArray(16 * 1024)
        while (remaining > 0L) {
            val skipped = try {
                rawIn.skip(remaining)
            } catch (_: Exception) {
                0L
            }
            if (skipped > 0L) {
                remaining -= skipped
            } else {
                val toRead = remaining.coerceAtMost(skipBuf.size.toLong()).toInt()
                val n = rawIn.read(skipBuf, 0, toRead)
                if (n <= 0) break
                remaining -= n
            }
        }
    }

    private fun copyBytes(input: InputStream, out: BufferedOutputStream, maxBytes: Long) {
        val buf = ByteArray(64 * 1024)
        var remaining = maxBytes
        while (remaining > 0L) {
            val toRead = remaining.coerceAtMost(buf.size.toLong()).toInt()
            val n = input.read(buf, 0, toRead)
            if (n <= 0) break
            out.write(buf, 0, n)
            if (maxBytes != Long.MAX_VALUE) remaining -= n
        }
    }

    private fun serveThumb(out: BufferedOutputStream, uri: Uri, isHead: Boolean) {
        val idParam = uri.getQueryParameter("id")?.toLongOrNull()
        val typeParam = uri.getQueryParameter("type") ?: "video"
        if (idParam == null) {
            writeNotFound(out)
            return
        }
        val bytes = getThumbnailBytes(idParam, typeParam)
        if (bytes == null || bytes.isEmpty()) {
            writeNotFound(out)
            return
        }
        writeHeaders(
            out,
            status = "200 OK",
            contentType = "image/jpeg",
            contentLength = bytes.size.toLong(),
            extraHeaders = mapOf("Cache-Control" to "public, max-age=86400")
        )
        if (!isHead) out.write(bytes)
        out.flush()
    }

    fun getThumbnailBytes(idParam: Long, typeParam: String): ByteArray? {
        val cacheKey = "${typeParam}_$idParam"
        thumbCache.get(cacheKey)?.let { return it }

        val baseUri = if (typeParam == "image") {
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI
        } else {
            MediaStore.Video.Media.EXTERNAL_CONTENT_URI
        }
        val contentUri = ContentUris.withAppendedId(baseUri, idParam)

        var bmp: Bitmap? = null

        // 1. Android 10+ loadThumbnail
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            bmp = try {
                val sz = if (typeParam == "image") Size(280, 280) else Size(360, 202)
                context.contentResolver.loadThumbnail(contentUri, sz, null)
            } catch (_: Exception) {
                null
            }
        }

        // 2. Legacy MediaStore.Thumbnails fallback
        if (bmp == null) {
            @Suppress("DEPRECATION")
            bmp = try {
                if (typeParam == "image") {
                    MediaStore.Images.Thumbnails.getThumbnail(
                        context.contentResolver,
                        idParam,
                        MediaStore.Images.Thumbnails.MINI_KIND,
                        null
                    )
                } else {
                    MediaStore.Video.Thumbnails.getThumbnail(
                        context.contentResolver,
                        idParam,
                        MediaStore.Video.Thumbnails.MINI_KIND,
                        null
                    )
                }
            } catch (_: Exception) {
                null
            }
        }

        // 3. Video frame extraction via MediaMetadataRetriever
        if (bmp == null && typeParam == "video") {
            val mmr = MediaMetadataRetriever()
            bmp = try {
                mmr.setDataSource(context, contentUri)
                mmr.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: mmr.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: mmr.frameAtTime
            } catch (_: Exception) {
                null
            } finally {
                try {
                    mmr.release()
                } catch (_: Exception) {
                    // ignore
                }
            }
        }

        // 4. Image stream decode fallback
        if (bmp == null && typeParam == "image") {
            bmp = try {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                context.contentResolver.openInputStream(contentUri)?.use {
                    BitmapFactory.decodeStream(it, null, bounds)
                }
                var sample = 1
                while (bounds.outWidth / sample > 512 || bounds.outHeight / sample > 512) {
                    sample *= 2
                }
                val opts = BitmapFactory.Options().apply { inSampleSize = sample }
                context.contentResolver.openInputStream(contentUri)?.use {
                    BitmapFactory.decodeStream(it, null, opts)
                }
            } catch (_: Exception) {
                null
            }
        }

        val finalBmp = bmp ?: return null
        val scaled = scaleDownIfNeeded(finalBmp, 420)
        val baos = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 74, baos)
        val result = baos.toByteArray()
        if (scaled !== finalBmp) scaled.recycle()
        if (result.isNotEmpty()) {
            thumbCache.put(cacheKey, result)
        }
        return result
    }

    private fun scaleDownIfNeeded(bmp: Bitmap, maxDim: Int): Bitmap {
        val w = bmp.width
        val h = bmp.height
        if (w <= maxDim && h <= maxDim) return bmp
        val ratio = if (w >= h) maxDim.toFloat() / w else maxDim.toFloat() / h
        val nw = (w * ratio).toInt().coerceAtLeast(1)
        val nh = (h * ratio).toInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(bmp, nw, nh, true)
    }

    private fun resolveMime(contentUri: Uri, typeParam: String): String {
        val detected = try {
            context.contentResolver.getType(contentUri)
        } catch (_: Exception) {
            null
        }
        if (!detected.isNullOrBlank() && detected != "application/octet-stream") {
            return detected
        }
        return if (typeParam == "image") "image/jpeg" else "video/mp4"
    }

    private fun resolveMimeFromPath(file: File): String {
        val ext = file.extension.lowercase()
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { return it }
        return when (ext) {
            "mp4", "m4v" -> "video/mp4"
            "webm" -> "video/webm"
            "mkv" -> "video/x-matroska"
            "3gp" -> "video/3gpp"
            "mov" -> "video/quicktime"
            "avi" -> "video/x-msvideo"
            "jpg", "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "webp" -> "image/webp"
            else -> "video/mp4"
        }
    }

    private fun queryContentLength(uri: Uri): Long {
        return try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (idx >= 0 && !c.isNull(idx)) c.getLong(idx) else -1L
                } else -1L
            } ?: -1L
        } catch (_: Exception) {
            -1L
        }
    }

    private fun writeNotFound(out: BufferedOutputStream) {
        val body = "Not Found".toByteArray(Charsets.UTF_8)
        writeHeaders(out, "404 Not Found", "text/plain", body.size.toLong(), emptyMap())
        out.write(body)
        out.flush()
    }

    private fun writeHeaders(
        out: BufferedOutputStream,
        status: String,
        contentType: String,
        contentLength: Long,
        extraHeaders: Map<String, String>
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append("\r\n")
        sb.append("Content-Type: ").append(contentType).append("\r\n")
        if (contentLength >= 0L) {
            sb.append("Content-Length: ").append(contentLength).append("\r\n")
        }
        sb.append("Access-Control-Allow-Origin: *\r\n")
        sb.append("Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n")
        sb.append("Access-Control-Allow-Headers: Range, Content-Type\r\n")
        sb.append("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n")
        extraHeaders.forEach { (k, v) ->
            sb.append(k).append(": ").append(v).append("\r\n")
        }
        sb.append("Connection: close\r\n\r\n")
        out.write(sb.toString().toByteArray(Charsets.US_ASCII))
    }
}
