package app.panda.mobile

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

internal class OfflineDownloadManager(
    private val rootDir: File,
    private val httpClient: OkHttpClient,
    private val gson: Gson,
    private val playlistProvider: (String) -> String?,
    private val sessionKey: String,
) {
    private val indexFile = File(rootDir, "index.json")
    private val indexLock = Any()
    private val taskExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "panda-offline-task").apply { isDaemon = true }
    }
    private val cancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
    private val activeTasks = ConcurrentHashMap<String, Future<*>>()

    init {
        if (!rootDir.exists()) rootDir.mkdirs()
        synchronized(indexLock) {
            val arr = readIndexLocked()
            var changed = false
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("status")?.asString == "downloading") {
                    obj.addProperty("status", "failed")
                    obj.addProperty("error", "下載中斷，請重新下載")
                    changed = true
                }
            }
            if (changed) writeIndexLocked(arr)
        }
    }

    fun listTasks(): JsonArray = synchronized(indexLock) {
        readIndexLocked()
    }

    fun startDownload(
        rawTaskId: String,
        title: String,
        url: String,
        type: String,
        headers: Map<String, String>,
    ): JsonObject {
        val taskId = sanitizeId(rawTaskId)
        if (activeTasks.containsKey(taskId)) {
            return JsonObject().apply {
                addProperty("ok", true)
                addProperty("taskId", taskId)
                addProperty("alreadyRunning", true)
            }
        }
        val normalizedType = if (type.equals("mp4", ignoreCase = true)) "mp4" else "hls"
        val playlistSnapshot = extractLocalPlaylistId(url)?.let { id -> playlistProvider(id) }

        val cancelFlag = AtomicBoolean(false)
        cancelFlags[taskId] = cancelFlag

        upsertTask(
            JsonObject().apply {
                addProperty("taskId", taskId)
                addProperty("title", title.ifBlank { taskId }.take(120))
                addProperty("type", normalizedType)
                addProperty("status", "downloading")
                addProperty("done", 0)
                addProperty("total", 0)
                addProperty("bytes", 0L)
                addProperty("localEntry", "")
                addProperty("error", "")
                addProperty("updatedAt", System.currentTimeMillis())
            }
        )

        val future = taskExecutor.submit {
            val taskDir = File(rootDir, taskId)
            try {
                if (taskDir.exists()) taskDir.deleteRecursively()
                if (!taskDir.mkdirs()) throw IOException("無法建立離線資料夾")

                val localEntry = if (normalizedType == "mp4") {
                    val bytes = downloadWithRetry(url, File(taskDir, "video.mp4"), headers, cancelFlag)
                    updateTask(taskId, "completed", 1, 1, bytes, "video.mp4", "")
                    "video.mp4"
                } else {
                    downloadHls(taskId, taskDir, url, playlistSnapshot, headers, cancelFlag)
                }

                if (localEntry.isEmpty()) throw IOException("離線檔案寫入失敗")
            } catch (_: CancelledException) {
                taskDir.deleteRecursively()
                updateTask(taskId, "cancelled", 0, 0, 0L, "", "已取消")
            } catch (e: Exception) {
                taskDir.deleteRecursively()
                updateTask(taskId, "failed", 0, 0, 0L, "", e.message ?: "下載失敗")
            } finally {
                cancelFlags.remove(taskId)
                activeTasks.remove(taskId)
            }
        }
        activeTasks[taskId] = future

        return JsonObject().apply {
            addProperty("ok", true)
            addProperty("taskId", taskId)
        }
    }

    fun cancelDownload(rawTaskId: String): Boolean {
        val taskId = sanitizeId(rawTaskId)
        val flag = cancelFlags[taskId] ?: return false
        flag.set(true)
        return true
    }

    fun removeDownload(rawTaskId: String): Boolean {
        val taskId = sanitizeId(rawTaskId)
        cancelDownload(taskId)
        val taskDir = File(rootDir, taskId)
        if (taskDir.exists()) taskDir.deleteRecursively()
        synchronized(indexLock) {
            val arr = readIndexLocked()
            val next = JsonArray()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString != taskId) next.add(obj)
            }
            writeIndexLocked(next)
        }
        return true
    }

    fun resolveLocalFile(rawTaskId: String, rawFileName: String): File? {
        val taskId = sanitizeId(rawTaskId)
        if (rawFileName.isEmpty() || rawFileName.contains("..") || rawFileName.contains('/') || rawFileName.contains('\\')) {
            return null
        }
        val rootCanonical = rootDir.canonicalFile
        val target = File(File(rootDir, taskId), rawFileName).canonicalFile
        if (!target.path.startsWith(rootCanonical.path + File.separator)) return null
        return target.takeIf { it.exists() && it.isFile }
    }

    fun guessMimeType(fileName: String): String = when {
        fileName.endsWith(".m3u8", ignoreCase = true) -> "application/vnd.apple.mpegurl; charset=utf-8"
        fileName.endsWith(".ts", ignoreCase = true) -> "video/mp2t"
        fileName.endsWith(".m4s", ignoreCase = true) -> "video/iso.segment"
        fileName.endsWith(".mp4", ignoreCase = true) -> "video/mp4"
        else -> "application/octet-stream"
    }

    fun parseRange(header: String?, total: Long): LongRange? {
        if (header.isNullOrBlank() || total <= 0L || !header.startsWith("bytes=")) return null
        val spec = header.removePrefix("bytes=").substringBefore(',').trim()
        val dash = spec.indexOf('-')
        if (dash < 0) return null
        val startStr = spec.substring(0, dash).trim()
        val endStr = spec.substring(dash + 1).trim()
        return if (startStr.isEmpty()) {
            val suffix = endStr.toLongOrNull() ?: return null
            if (suffix <= 0L) null else maxOf(0L, total - suffix) until total
        } else {
            val start = startStr.toLongOrNull() ?: return null
            val end = if (endStr.isEmpty()) total - 1 else (endStr.toLongOrNull() ?: return null).coerceAtMost(total - 1)
            if (start !in 0 until total || start > end) null else start..end
        }
    }

    fun copyFileRange(file: File, range: LongRange?, out: java.io.OutputStream) {
        val start = range?.first ?: 0L
        val length = range?.let { it.last - it.first + 1 } ?: file.length()
        FileInputStream(file).use { input ->
            var skipLeft = start
            while (skipLeft > 0L) {
                val skipped = input.skip(skipLeft)
                if (skipped <= 0L) {
                    if (input.read() < 0) return
                    skipLeft -= 1L
                } else {
                    skipLeft -= skipped
                }
            }
            val buf = ByteArray(16 * 1024)
            var left = length
            while (left > 0L) {
                val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                if (n <= 0) break
                out.write(buf, 0, n)
                left -= n
            }
        }
        out.flush()
    }

    fun shutdown() {
        cancelFlags.values.forEach { it.set(true) }
        taskExecutor.shutdownNow()
    }

    private data class UrlJob(val url: String, val localName: String)

    private fun extractLocalPlaylistId(url: String): String? {
        val parsed = url.toHttpUrlOrNull() ?: return null
        val prefix = "/__panda/playlist/$sessionKey/"
        if (parsed.host != "127.0.0.1" || !parsed.encodedPath.startsWith(prefix) || !parsed.encodedPath.endsWith(".m3u8")) {
            return null
        }
        return parsed.encodedPath.removePrefix(prefix).removeSuffix(".m3u8").takeIf { it.isNotEmpty() }
    }

    private fun downloadHls(
        taskId: String,
        taskDir: File,
        entryUrl: String,
        playlistSnapshot: String?,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
    ): String {
        val (playlistUrl, text) = resolveMediaPlaylist(entryUrl, playlistSnapshot, headers, cancelFlag)
        if (text.contains("#EXT-X-BYTERANGE")) {
            throw IOException("暫不支援 BYTERANGE 格式的 HLS 影片")
        }
        val baseHttpUrl = playlistUrl.toHttpUrlOrNull() ?: throw IOException("播放清單網址無效")

        val uriPattern = Regex("""URI="([^"]+)"""")
        val assetMap = LinkedHashMap<String, String>()
        val keyJobs = mutableListOf<UrlJob>()
        val segJobs = mutableListOf<UrlJob>()
        val rewritten = mutableListOf<String>()

        for (raw in text.lineSequence()) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-MAP:")) {
                val isMap = line.startsWith("#EXT-X-MAP:")
                val replaced = uriPattern.replace(line) { m ->
                    val absUrl = baseHttpUrl.resolve(m.groupValues[1])?.toString()
                        ?: throw IOException("清單內的金鑰／初始化網址無效")
                    val localName = assetMap.getOrPut(absUrl) {
                        val name = "${if (isMap) "init" else "key"}_${keyJobs.size}.${if (isMap) "mp4" else "bin"}"
                        keyJobs.add(UrlJob(absUrl, name))
                        name
                    }
                    """URI="$localName""""
                }
                rewritten.add(replaced)
                continue
            }
            if (line.startsWith("#")) {
                if (line.startsWith("#EXT")) rewritten.add(line)
                continue
            }
            val absUrl = baseHttpUrl.resolve(line)?.toString() ?: throw IOException("分片網址無效")
            val localName = "seg_${String.format(Locale.US, "%05d", segJobs.size)}.ts"
            segJobs.add(UrlJob(absUrl, localName))
            rewritten.add(localName)
        }

        if (segJobs.isEmpty()) throw IOException("播放清單內沒有可下載的分片")
        if (segJobs.size > MAX_SEGMENTS) throw IOException("分片數量過多（疑似直播串流，不支援離線下載）")

        val totalBytes = AtomicLong(0L)
        for (job in keyJobs) {
            throwIfCancelled(cancelFlag)
            totalBytes.addAndGet(downloadWithRetry(job.url, File(taskDir, job.localName), headers, cancelFlag))
        }

        val totalSegs = segJobs.size
        val doneSegs = AtomicInteger(0)
        val nextIdx = AtomicInteger(0)
        val firstError = AtomicReference<Exception?>(null)
        val segPool = Executors.newFixedThreadPool(minOf(4, totalSegs)) { r ->
            Thread(r, "panda-offline-seg").apply { isDaemon = true }
        }

        try {
            val workers = (0 until minOf(4, totalSegs)).map {
                segPool.submit {
                    try {
                        while (!cancelFlag.get() && firstError.get() == null) {
                            val idx = nextIdx.getAndIncrement()
                            if (idx >= totalSegs) break
                            val job = segJobs[idx]
                            val bytes = downloadWithRetry(job.url, File(taskDir, job.localName), headers, cancelFlag)
                            val totalSoFar = totalBytes.addAndGet(bytes)
                            val doneNow = doneSegs.incrementAndGet()
                            if (doneNow == totalSegs || doneNow % 5 == 0) {
                                updateTask(taskId, "downloading", doneNow, totalSegs, totalSoFar, "", "")
                            }
                        }
                    } catch (e: Exception) {
                        firstError.compareAndSet(null, e)
                        cancelFlag.set(true)
                    }
                }
            }
            workers.forEach { it.get() }
        } finally {
            segPool.shutdownNow()
        }

        firstError.get()?.let { throw it }
        throwIfCancelled(cancelFlag)

        val playlistOut = rewritten.joinToString("\n") + "\n"
        File(taskDir, "playlist.m3u8").writeText(playlistOut, Charsets.UTF_8)
        updateTask(taskId, "completed", totalSegs, totalSegs, totalBytes.get(), "playlist.m3u8", "")
        return "playlist.m3u8"
    }

    private fun resolveMediaPlaylist(
        startUrl: String,
        initialBody: String?,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
    ): Pair<String, String> {
        var currentUrl = startUrl
        var pendingBody = initialBody
        repeat(4) {
            throwIfCancelled(cancelFlag)
            val (finalUrl, body) = if (pendingBody != null) {
                val snap = pendingBody!!
                pendingBody = null
                currentUrl to snap
            } else {
                fetchText(currentUrl, headers)
            }
            if (!body.contains("#EXT-X-STREAM-INF")) return finalUrl to body

            val base = finalUrl.toHttpUrlOrNull() ?: throw IOException("無效的主播放清單網址")
            val lines = body.lineSequence().map { it.trim() }.toList()
            val bwRegex = Regex("""BANDWIDTH=(\d+)""")
            var bestBw = -1L
            var bestUrl: String? = null
            for (i in lines.indices) {
                val line = lines[i]
                if (!line.startsWith("#EXT-X-STREAM-INF")) continue
                val bw = bwRegex.find(line)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
                for (j in i + 1 until lines.size) {
                    val next = lines[j]
                    if (next.isEmpty() || next.startsWith("#")) continue
                    if (bw >= bestBw) {
                        bestBw = bw
                        bestUrl = base.resolve(next)?.toString()
                    }
                    break
                }
            }
            currentUrl = bestUrl ?: throw IOException("主播放清單內沒有可用畫質")
        }
        throw IOException("HLS 播放清單跳轉層數過多")
    }

    private fun buildRequest(url: String, headers: Map<String, String>): Request {
        val builder = Request.Builder().url(url)
        headers.forEach { (k, v) -> if (v.isNotEmpty()) builder.header(k, v) }
        return builder.build()
    }

    private fun fetchText(url: String, headers: Map<String, String>): Pair<String, String> {
        httpClient.newCall(buildRequest(url, headers)).execute().use { resp ->
            if (!resp.isSuccessful) throw IOException("HTTP ${resp.code}")
            val text = resp.body?.string() ?: throw IOException("空白播放清單")
            return resp.request.url.toString() to text
        }
    }

    private fun downloadWithRetry(
        url: String,
        dest: File,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
    ): Long {
        var lastError: Exception? = null
        repeat(3) { attempt ->
            throwIfCancelled(cancelFlag)
            try {
                return downloadFileAtomic(url, dest, headers, cancelFlag)
            } catch (e: CancelledException) {
                throw e
            } catch (e: Exception) {
                lastError = e
                if (attempt < 2) {
                    try {
                        Thread.sleep(600L * (attempt + 1))
                    } catch (_: InterruptedException) {
                        throw CancelledException()
                    }
                }
            }
        }
        throw lastError ?: IOException("下載失敗")
    }

    private fun downloadFileAtomic(
        url: String,
        dest: File,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
    ): Long {
        val tmp = File(dest.parentFile, "${dest.name}.part")
        var total = 0L
        try {
            httpClient.newCall(buildRequest(url, headers)).execute().use { resp ->
                if (!resp.isSuccessful) throw IOException("HTTP ${resp.code}")
                val body = resp.body ?: throw IOException("空白回應內容")
                body.byteStream().use { input ->
                    FileOutputStream(tmp).use { output ->
                        val buf = ByteArray(16 * 1024)
                        while (true) {
                            throwIfCancelled(cancelFlag)
                            val n = input.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                            total += n
                        }
                        output.flush()
                    }
                }
            }
            if (dest.exists()) dest.delete()
            if (!tmp.renameTo(dest)) {
                tmp.copyTo(dest, overwrite = true)
                tmp.delete()
            }
            return total
        } catch (e: Exception) {
            tmp.delete()
            throw e
        }
    }

    private fun throwIfCancelled(flag: AtomicBoolean) {
        if (flag.get() || Thread.currentThread().isInterrupted) throw CancelledException()
    }

    private fun sanitizeId(raw: String): String {
        val clean = raw.replace(Regex("""[^a-zA-Z0-9._-]"""), "_").replace("..", "_").take(80)
        return if (clean.isEmpty() || clean == ".") "task_${System.currentTimeMillis()}" else clean
    }

    private fun readIndexLocked(): JsonArray {
        if (!indexFile.exists()) return JsonArray()
        return try {
            JsonParser.parseString(indexFile.readText(Charsets.UTF_8)).asJsonArray
        } catch (_: Exception) {
            JsonArray()
        }
    }

    private fun writeIndexLocked(arr: JsonArray) {
        val tmp = File(rootDir, "index.json.tmp")
        tmp.writeText(gson.toJson(arr), Charsets.UTF_8)
        if (indexFile.exists()) indexFile.delete()
        if (!tmp.renameTo(indexFile)) {
            tmp.copyTo(indexFile, overwrite = true)
            tmp.delete()
        }
    }

    private fun upsertTask(item: JsonObject) {
        val taskId = item.get("taskId").asString
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                if (arr[i].asJsonObject.get("taskId")?.asString == taskId) {
                    arr.set(i, item)
                    writeIndexLocked(arr)
                    return
                }
            }
            arr.add(item)
            writeIndexLocked(arr)
        }
    }

    private fun updateTask(
        taskId: String,
        status: String,
        done: Int,
        total: Int,
        bytes: Long,
        localEntry: String,
        error: String,
    ) {
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString == taskId) {
                    obj.addProperty("status", status)
                    obj.addProperty("done", done)
                    obj.addProperty("total", total)
                    obj.addProperty("bytes", bytes)
                    if (localEntry.isNotEmpty()) obj.addProperty("localEntry", localEntry)
                    obj.addProperty("error", error)
                    obj.addProperty("updatedAt", System.currentTimeMillis())
                    writeIndexLocked(arr)
                    return
                }
            }
        }
    }

    private class CancelledException : RuntimeException()

    companion object {
        private const val MAX_SEGMENTS = 10_000
    }
}
