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
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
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
    private val configLock = Any()
    private val configFile = File(rootDir, "config.json")
    @Volatile private var maxConcurrentTasks = DEFAULT_MAX_TASKS
    @Volatile private var maxSegmentsPerTask = DEFAULT_MAX_SEGMENTS
    private val taskExecutor = ThreadPoolExecutor(
        DEFAULT_MAX_TASKS,
        DEFAULT_MAX_TASKS,
        30L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
    ) { r ->
        Thread(r, "panda-offline-task").apply { isDaemon = true }
    }
    private val cancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
    private val activeTasks = ConcurrentHashMap<String, Future<*>>()

    init {
        if (!rootDir.exists()) rootDir.mkdirs()
        synchronized(configLock) { loadConfigLocked() }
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
        showId: String = "",
        episode: Int = 0,
        episodeKey: String = "",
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
                addProperty("sourceUrl", url)
                addProperty("showId", showId)
                addProperty("episode", episode)
                addProperty("episodeKey", episodeKey)
            }
        )

        val future = taskExecutor.submit {
            val taskDir = File(rootDir, taskId)
            try {
                if (taskDir.exists()) taskDir.deleteRecursively()
                if (!taskDir.mkdirs()) throw IOException("無法建立離線資料夾")

                val localEntry = if (normalizedType == "mp4") {
                    val bytes = downloadWithRetry(url, File(taskDir, "video.mp4"), headers, cancelFlag, null, "影片")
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

    fun renameTask(rawTaskId: String, newTitle: String): Boolean {
        val taskId = sanitizeId(rawTaskId)
        val cleanTitle = newTitle.trim().take(120)
        if (cleanTitle.isEmpty()) return false
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString == taskId) {
                    obj.addProperty("title", cleanTitle)
                    writeIndexLocked(arr)
                    return true
                }
            }
        }
        return false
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

    fun getConfig(): JsonObject = synchronized(configLock) {
        JsonObject().apply {
            addProperty("ok", true)
            addProperty("maxTasks", maxConcurrentTasks)
            addProperty("maxSegments", maxSegmentsPerTask)
        }
    }

    fun updateConfig(newMaxTasks: Int?, newMaxSegments: Int?): JsonObject = synchronized(configLock) {
        if (newMaxTasks != null) {
            maxConcurrentTasks = newMaxTasks.coerceIn(1, MAX_ALLOWED_TASKS)
            applyTaskPoolSizeLocked(maxConcurrentTasks)
        }
        if (newMaxSegments != null) {
            maxSegmentsPerTask = newMaxSegments.coerceIn(1, MAX_ALLOWED_SEGMENTS)
        }
        saveConfigLocked()
        JsonObject().apply {
            addProperty("ok", true)
            addProperty("maxTasks", maxConcurrentTasks)
            addProperty("maxSegments", maxSegmentsPerTask)
        }
    }

    private fun applyTaskPoolSizeLocked(size: Int) {
        val target = size.coerceIn(1, MAX_ALLOWED_TASKS)
        if (target >= taskExecutor.maximumPoolSize) {
            taskExecutor.maximumPoolSize = target
            taskExecutor.corePoolSize = target
        } else {
            taskExecutor.corePoolSize = target
            taskExecutor.maximumPoolSize = target
        }
    }

    private fun loadConfigLocked() {
        if (!configFile.exists()) return
        try {
            val obj = JsonParser.parseString(configFile.readText(Charsets.UTF_8)).asJsonObject
            val tasks = obj.get("maxTasks")?.asInt?.coerceIn(1, MAX_ALLOWED_TASKS) ?: DEFAULT_MAX_TASKS
            val segs = obj.get("maxSegments")?.asInt?.coerceIn(1, MAX_ALLOWED_SEGMENTS) ?: DEFAULT_MAX_SEGMENTS
            maxConcurrentTasks = tasks
            maxSegmentsPerTask = segs
            applyTaskPoolSizeLocked(tasks)
        } catch (_: Exception) {
            // 讀取失敗就用預設值
        }
    }

    private fun saveConfigLocked() {
        try {
            val obj = JsonObject().apply {
                addProperty("maxTasks", maxConcurrentTasks)
                addProperty("maxSegments", maxSegmentsPerTask)
            }
            configFile.writeText(gson.toJson(obj), Charsets.UTF_8)
        } catch (_: Exception) {
            // ignore
        }
    }
    
    fun shutdown() {
        cancelFlags.values.forEach { it.set(true) }
        taskExecutor.shutdownNow()
    }

    private data class ByteRange(val offset: Long, val length: Long)
    private data class UrlJob(val url: String, val localName: String, val range: ByteRange? = null)

    private fun parseByteRangeSpec(raw: String): Pair<Long, Long?>? {
        val match = BYTE_RANGE_REGEX.matchEntire(raw.trim()) ?: return null
        val len = match.groupValues[1].toLongOrNull() ?: return null
        if (len <= 0L) return null
        val off = match.groupValues[2].takeIf { it.isNotEmpty() }?.toLongOrNull()
        return len to off
    }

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
        val baseHttpUrl = playlistUrl.toHttpUrlOrNull() ?: throw IOException("清單錯誤：播放清單網址無效")

        val uriPattern = Regex("""URI="([^"]+)"""")
        val mapRangePattern = Regex("""BYTERANGE="([^"]+)"""")
        val stripMapRangeTrailing = Regex("""\s*,\s*BYTERANGE="[^"]+"""")
        val stripMapRangeLeading = Regex("""BYTERANGE="[^"]+"\s*,\s*""")

        val hasMap = text.contains("#EXT-X-MAP:")
        val segExt = if (hasMap) "m4s" else "ts"

        val assetMap = LinkedHashMap<String, String>()
        val keyJobs = mutableListOf<UrlJob>()
        val segJobs = mutableListOf<UrlJob>()
        val rewritten = mutableListOf<String>()

        var pendingByteRange: Pair<Long, Long?>? = null
        val lastEndByUrl = HashMap<String, Long>()

        for (raw in text.lineSequence()) {
            val line = raw.trim()
            if (line.isEmpty()) continue

            if (line.startsWith("#EXT-X-BYTERANGE:")) {
                val spec = line.removePrefix("#EXT-X-BYTERANGE:")
                pendingByteRange = parseByteRangeSpec(spec)
                    ?: throw IOException("清單錯誤：無法解析 BYTERANGE（$spec）")
                continue
            }

            if (line.startsWith("#EXT-X-KEY:")) {
                val replaced = uriPattern.replace(line) { m ->
                    val absUrl = baseHttpUrl.resolve(m.groupValues[1])?.toString()
                        ?: throw IOException("清單錯誤：金鑰網址無效")
                    val cacheKey = "KEY:$absUrl"
                    val localName = assetMap.getOrPut(cacheKey) {
                        val name = "key_${keyJobs.size}.bin"
                        keyJobs.add(UrlJob(absUrl, name, null))
                        name
                    }
                    """URI="$localName""""
                }
                rewritten.add(replaced)
                continue
            }

            if (line.startsWith("#EXT-X-MAP:")) {
                val mapRange = mapRangePattern.find(line)?.groupValues?.get(1)?.let { spec ->
                    val parsed = parseByteRangeSpec(spec)
                        ?: throw IOException("清單錯誤：無法解析 MAP BYTERANGE（$spec）")
                    ByteRange(offset = parsed.second ?: 0L, length = parsed.first)
                }
                val replaced = uriPattern.replace(line) { m ->
                    val absUrl = baseHttpUrl.resolve(m.groupValues[1])?.toString()
                        ?: throw IOException("清單錯誤：初始化片段網址無效")
                    val cacheKey = "MAP:$absUrl@${mapRange?.offset ?: -1}@${mapRange?.length ?: -1}"
                    val localName = assetMap.getOrPut(cacheKey) {
                        val name = "init_${keyJobs.size}.mp4"
                        keyJobs.add(UrlJob(absUrl, name, mapRange))
                        name
                    }
                    """URI="$localName""""
                }
                    .replace(stripMapRangeTrailing, "")
                    .replace(stripMapRangeLeading, "")
                rewritten.add(replaced)
                continue
            }

            if (line.startsWith("#")) {
                if (line.startsWith("#EXT")) rewritten.add(line)
                continue
            }

            val absUrl = baseHttpUrl.resolve(line)?.toString() ?: throw IOException("清單錯誤：分片網址無效")
            val segRange = pendingByteRange?.let { (len, explicitOffset) ->
                val offset = explicitOffset ?: (lastEndByUrl[absUrl] ?: 0L)
                lastEndByUrl[absUrl] = offset + len
                ByteRange(offset = offset, length = len)
            }
            pendingByteRange = null

            val localName = "seg_${String.format(Locale.US, "%05d", segJobs.size)}.$segExt"
            segJobs.add(UrlJob(absUrl, localName, segRange))
            rewritten.add(localName)
        }

        if (segJobs.isEmpty()) throw IOException("清單錯誤：播放清單內沒有可下載的分片")
        if (segJobs.size > MAX_SEGMENTS) throw IOException("清單錯誤：分片過多（疑似直播串流）")

        val totalBytes = AtomicLong(0L)
        for (job in keyJobs) {
            throwIfCancelled(cancelFlag)
            totalBytes.addAndGet(downloadWithRetry(job.url, File(taskDir, job.localName), headers, cancelFlag, job.range, "金鑰/初始化"))
        }

        val totalSegs = segJobs.size
        val doneSegs = AtomicInteger(0)
        val nextIdx = AtomicInteger(0)
        val firstError = AtomicReference<Exception?>(null)
        val workerCount = minOf(maxSegmentsPerTask, totalSegs)
        val segPool = Executors.newFixedThreadPool(workerCount) { r ->
            Thread(r, "panda-offline-seg").apply { isDaemon = true }
        }

        try {
            val workers = (0 until workerCount).map {
                segPool.submit {
                    try {
                        while (!cancelFlag.get() && firstError.get() == null) {
                            val idx = nextIdx.getAndIncrement()
                            if (idx >= totalSegs) break
                            val job = segJobs[idx]
                            val bytes = downloadWithRetry(
                                job.url,
                                File(taskDir, job.localName),
                                headers,
                                cancelFlag,
                                job.range,
                                "分片 ${idx + 1}/$totalSegs",
                            )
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
                fetchTextWithRetry(currentUrl, headers, cancelFlag)
            }
            if (!body.contains("#EXT-X-STREAM-INF")) return finalUrl to body

            val base = finalUrl.toHttpUrlOrNull() ?: throw IOException("清單錯誤：主播放清單網址無效")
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
            currentUrl = bestUrl ?: throw IOException("清單錯誤：主播放清單沒有可用畫質")
        }
        throw IOException("清單錯誤：播放清單跳轉層數過多")
    }

    private fun buildRequest(url: String, headers: Map<String, String>, range: ByteRange? = null): Request {
        val builder = Request.Builder().url(url)
        headers.forEach { (k, v) -> if (v.isNotEmpty()) builder.header(k, v) }
        if (range != null) {
            val end = range.offset + range.length - 1
            builder.header("Range", "bytes=${range.offset}-$end")
            builder.header("Accept-Encoding", "identity")
        }
        return builder.build()
    }

    private fun fetchTextWithRetry(
        url: String,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
    ): Pair<String, String> {
        var lastError: Exception? = null
        repeat(5) { attempt ->
            throwIfCancelled(cancelFlag)
            try {
                httpClient.newCall(buildRequest(url, headers)).execute().use { resp ->
                    if (!resp.isSuccessful) throw HttpStatusException(resp.code, "清單錯誤：HTTP ${resp.code}")
                    val text = resp.body?.string() ?: throw IOException("清單錯誤：空白播放清單")
                    return resp.request.url.toString() to text
                }
            } catch (e: CancelledException) {
                throw e
            } catch (e: HttpStatusException) {
                lastError = e
                if (e.code !in RETRYABLE_HTTP_CODES || attempt >= 4) throw e
            } catch (e: Exception) {
                lastError = IOException("清單錯誤：${e.message ?: "連線失敗"}")
                if (attempt >= 4) throw lastError!!
            }
            sleepBackoff(attempt)
        }
        throw lastError ?: IOException("清單錯誤：下載失敗")
    }

    private fun downloadWithRetry(
        url: String,
        dest: File,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
        range: ByteRange?,
        label: String,
    ): Long {
        var lastError: Exception? = null
        repeat(5) { attempt ->
            throwIfCancelled(cancelFlag)
            try {
                return downloadFileAtomic(url, dest, headers, cancelFlag, range, label)
            } catch (e: CancelledException) {
                throw e
            } catch (e: HttpStatusException) {
                lastError = e
                if (e.code !in RETRYABLE_HTTP_CODES || attempt >= 4) throw e
            } catch (e: Exception) {
                lastError = IOException("$label：${e.message ?: "下載失敗"}")
                if (attempt >= 4) throw lastError!!
            }
            sleepBackoff(attempt)
        }
        throw lastError ?: IOException("$label：下載失敗")
    }

    private fun sleepBackoff(attempt: Int) {
        try {
            Thread.sleep(800L * (attempt + 1))
        } catch (_: InterruptedException) {
            throw CancelledException()
        }
    }

    private fun downloadFileAtomic(
        url: String,
        dest: File,
        headers: Map<String, String>,
        cancelFlag: AtomicBoolean,
        range: ByteRange?,
        label: String,
    ): Long {
        val tmp = File(dest.parentFile, "${dest.name}.part")
        var total = 0L
        try {
            httpClient.newCall(buildRequest(url, headers, range)).execute().use { resp ->
                if (!resp.isSuccessful) throw HttpStatusException(resp.code, "$label：HTTP ${resp.code}")
                val body = resp.body ?: throw IOException("$label：空白回應內容")
                body.byteStream().use { input ->
                    val buf = ByteArray(16 * 1024)
                    val sliceLimit = if (range != null && resp.code == 200) {
                        var skipLeft = range.offset
                        while (skipLeft > 0L) {
                            throwIfCancelled(cancelFlag)
                            val n = input.read(buf, 0, minOf(buf.size.toLong(), skipLeft).toInt())
                            if (n <= 0) throw IOException("$label：偏移量超出檔案範圍")
                            skipLeft -= n
                        }
                        range.length
                    } else {
                        Long.MAX_VALUE
                    }

                    FileOutputStream(tmp).use { output ->
                        var remaining = sliceLimit
                        while (remaining > 0L) {
                            throwIfCancelled(cancelFlag)
                            val toRead = minOf(buf.size.toLong(), remaining).toInt()
                            val n = input.read(buf, 0, toRead)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                            total += n
                            if (remaining != Long.MAX_VALUE) remaining -= n
                        }
                        output.flush()
                    }
                }
            }
            if (total == 0L) throw IOException("$label：內容為空")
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
    private class HttpStatusException(val code: Int, message: String) : IOException(message)

    companion object {
        private const val MAX_SEGMENTS = 10_000
        private val BYTE_RANGE_REGEX = Regex("""^(\d+)(?:@(\d+))?$""")
        private val RETRYABLE_HTTP_CODES = setOf(408, 429, 502, 503, 504)
        private const val DEFAULT_MAX_TASKS = 2
        private const val DEFAULT_MAX_SEGMENTS = 4
        private const val MAX_ALLOWED_TASKS = 4
        private const val MAX_ALLOWED_SEGMENTS = 8
    }
}
