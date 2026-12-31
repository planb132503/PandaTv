package app.panda.mobile

import android.content.Context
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
    private val appContext: Context? = null,
) {
    private enum class StopReason { PAUSE, CANCEL }

    private val indexFile = File(rootDir, "index.json")
    private val indexLock = Any()
    private val configLock = Any()
    private val configFile = File(rootDir, "config.json")
    @Volatile private var maxConcurrentTasks = DEFAULT_MAX_TASKS
    @Volatile private var maxSegmentsPerTask = DEFAULT_MAX_SEGMENTS
    private val taskExecutor = ThreadPoolExecutor(
        DEFAULT_MAX_TASKS, DEFAULT_MAX_TASKS, 30L, TimeUnit.SECONDS, LinkedBlockingQueue(),
    ) { r -> Thread(r, "panda-offline-task").apply { isDaemon = true } }
    private val cancelFlags = ConcurrentHashMap<String, AtomicBoolean>()
    private val stopReasons = ConcurrentHashMap<String, StopReason>()
    private val activeTasks = ConcurrentHashMap<String, Future<*>>()
    private val runningTasks = ConcurrentHashMap.newKeySet<String>()
    private val thumbClient by lazy {
        httpClient.newBuilder().connectTimeout(5, TimeUnit.SECONDS).readTimeout(5, TimeUnit.SECONDS).build()
    }
    private val playlistClient by lazy {
        httpClient.newBuilder().connectTimeout(8, TimeUnit.SECONDS).readTimeout(12, TimeUnit.SECONDS).build()
    }

    init {
        if (!rootDir.exists()) rootDir.mkdirs()
        synchronized(configLock) { loadConfigLocked() }
        synchronized(indexLock) {
            val arr = readIndexLocked()
            var changed = false
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                val status = obj.get("status")?.asString
                if (status == "downloading" || status == "queued") {
                    obj.addProperty("status", "paused")
                    obj.addProperty("error", "")
                    changed = true
                }
            }
            if (changed) writeIndexLocked(arr)
        }
    }

    fun listTasks(): JsonArray = synchronized(indexLock) { readIndexLocked() }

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
        } catch (_: Exception) { }
    }

    private fun saveConfigLocked() {
        try {
            configFile.writeText(gson.toJson(JsonObject().apply {
                addProperty("maxTasks", maxConcurrentTasks)
                addProperty("maxSegments", maxSegmentsPerTask)
            }), Charsets.UTF_8)
        } catch (_: Exception) { }
    }

    private fun syncService() { OfflineDownloadService.update(appContext, activeTasks.size) }

    fun startDownload(
        rawTaskId: String, title: String, url: String, type: String, headers: Map<String, String>,
        showId: String = "", episode: Int = 0, episodeKey: String = "", poster: String = "", resume: Boolean = false,
    ): JsonObject {
        val taskId = sanitizeId(rawTaskId)
        if (activeTasks.containsKey(taskId)) {
            return JsonObject().apply {
                addProperty("ok", true); addProperty("taskId", taskId); addProperty("alreadyRunning", true)
            }
        }
        val normalizedType = if (type.equals("mp4", true)) "mp4" else "hls"
        val playlistSnapshot = extractLocalPlaylistId(url)?.let { playlistProvider(it) }
        val cancelFlag = AtomicBoolean(false)
        cancelFlags[taskId] = cancelFlag
        stopReasons.remove(taskId)

        val prev = findTask(taskId)
        val keepProgress = resume && prev != null
        val savedDone = if (keepProgress) (prev?.get("done")?.asInt ?: 0) else 0
        val savedTotal = if (keepProgress) (prev?.get("total")?.asInt ?: 0) else 0
        val savedBytes = if (keepProgress) (prev?.get("bytes")?.asLong ?: 0L) else 0L
        val savedHasThumb = if (keepProgress) (prev?.get("hasThumb")?.asBoolean ?: false) else false
        val savedDuration = if (keepProgress) (prev?.get("duration")?.asDouble ?: 0.0) else 0.0
        val savedPosition = if (keepProgress) (prev?.get("position")?.asDouble ?: 0.0) else 0.0
        val finalPoster = poster.ifBlank { prev?.get("poster")?.asString.orEmpty() }
        val finalShowId = showId.ifBlank { prev?.get("showId")?.asString.orEmpty() }
        val finalEpisode = if (episode > 0) episode else (prev?.get("episode")?.asInt ?: 0)
        val finalEpisodeKey = episodeKey.ifBlank { prev?.get("episodeKey")?.asString.orEmpty() }
        val finalTitle = title.ifBlank { prev?.get("title")?.asString.orEmpty().ifBlank { taskId } }.take(120)

        upsertTask(JsonObject().apply {
            addProperty("taskId", taskId)
            addProperty("title", finalTitle)
            addProperty("type", normalizedType)
            addProperty("status", "queued")
            addProperty("done", savedDone)
            addProperty("total", savedTotal)
            addProperty("bytes", savedBytes)
            addProperty("localEntry", "")
            addProperty("error", "")
            addProperty("updatedAt", System.currentTimeMillis())
            addProperty("sourceUrl", url)
            addProperty("showId", finalShowId)
            addProperty("episode", finalEpisode)
            addProperty("episodeKey", finalEpisodeKey)
            addProperty("poster", finalPoster)
            addProperty("hasThumb", savedHasThumb)
            addProperty("duration", savedDuration)
            addProperty("position", savedPosition)
            addProperty("completedAt", 0L)
            addProperty("needsSwitch", false)
        })

        val future = taskExecutor.submit {
            runningTasks.add(taskId)
            val taskDir = File(rootDir, taskId)
            try {
                throwIfStopped(taskId, cancelFlag)
                updateTaskStatus(taskId, "downloading", "")
                if (!keepProgress && taskDir.exists()) taskDir.deleteRecursively()
                if (!taskDir.exists() && !taskDir.mkdirs()) throw IOException("無法建立離線資料夾")

                val thumbFile = File(taskDir, "thumb.jpg")
                if (!thumbFile.exists() && (finalPoster.startsWith("http://", true) || finalPoster.startsWith("https://", true))) {
                    if (downloadThumb(finalPoster, thumbFile)) {
                        updateTask(taskId, "downloading", savedDone, savedTotal, savedBytes, "", "", hasThumb = true)
                    }
                } else if (thumbFile.exists() && !savedHasThumb) {
                    updateTask(taskId, "downloading", savedDone, savedTotal, savedBytes, "", "", hasThumb = true)
                }

                val localEntry = if (normalizedType == "mp4") {
                    val bytes = downloadWithRetry(url, File(taskDir, "video.mp4"), headers, taskId, cancelFlag, null, "影片", keepProgress)
                    updateTask(taskId, "completed", 1, 1, bytes, "video.mp4", "")
                    "video.mp4"
                } else {
                    downloadHls(taskId, taskDir, url, playlistSnapshot, headers, cancelFlag, keepProgress)
                }
                if (localEntry.isEmpty()) throw IOException("離線檔案寫入失敗")
            } catch (_: PausedException) {
                updateTaskStatus(taskId, "paused", "")
            } catch (_: CancelledException) {
                taskDir.deleteRecursively()
                updateTask(taskId, "cancelled", 0, 0, 0L, "", "已取消", hasThumb = false)
            } catch (e: Exception) {
                taskDir.deleteRecursively()
                updateTask(taskId, "failed", 0, 0, 0L, "", e.message ?: "下載失敗", hasThumb = false)
            } finally {
                runningTasks.remove(taskId)
                cancelFlags.remove(taskId)
                stopReasons.remove(taskId)
                activeTasks.remove(taskId)
                syncService()
            }
        }
        activeTasks[taskId] = future
        syncService()
        return JsonObject().apply { addProperty("ok", true); addProperty("taskId", taskId) }
    }

    fun pauseDownload(rawTaskId: String): Boolean {
        val taskId = sanitizeId(rawTaskId)
        val flag = cancelFlags[taskId]
        val future = activeTasks[taskId]
        if (flag == null && future == null) return false
        stopReasons[taskId] = StopReason.PAUSE
        flag?.set(true)
        if (!runningTasks.contains(taskId) && future != null) {
            future.cancel(false)
            activeTasks.remove(taskId); cancelFlags.remove(taskId); stopReasons.remove(taskId)
            updateTaskStatus(taskId, "paused", "")
            syncService()
        }
        return true
    }

    fun cancelDownload(rawTaskId: String): Boolean {
        val taskId = sanitizeId(rawTaskId)
        val flag = cancelFlags[taskId]
        val future = activeTasks[taskId]
        if (flag == null && future == null) return false
        stopReasons[taskId] = StopReason.CANCEL
        flag?.set(true)
        if (!runningTasks.contains(taskId) && future != null) {
            future.cancel(false)
            activeTasks.remove(taskId); cancelFlags.remove(taskId); stopReasons.remove(taskId)
            File(rootDir, taskId).deleteRecursively()
            updateTask(taskId, "cancelled", 0, 0, 0L, "", "已取消", hasThumb = false)
            syncService()
        }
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
        syncService()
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
                    obj.addProperty("title", cleanTitle); writeIndexLocked(arr); return true
                }
            }
        }
        return false
    }

    fun updateProgress(rawTaskId: String, position: Double, duration: Double): Boolean {
        val taskId = sanitizeId(rawTaskId)
        val safePos = if (position.isFinite() && position > 0.0) position else 0.0
        val safeDur = if (duration.isFinite() && duration > 0.0) duration else 0.0
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString == taskId) {
                    obj.addProperty("position", safePos)
                    if (safeDur > 0.0) obj.addProperty("duration", safeDur)
                    writeIndexLocked(arr); return true
                }
            }
        }
        return false
    }

    fun resolveLocalFile(rawTaskId: String, rawFileName: String): File? {
        val taskId = sanitizeId(rawTaskId)
        if (rawFileName.isEmpty() || rawFileName.contains("..") || rawFileName.contains('/') || rawFileName.contains('\\')) return null
        val rootCanonical = rootDir.canonicalFile
        val target = File(File(rootDir, taskId), rawFileName).canonicalFile
        if (!target.path.startsWith(rootCanonical.path + File.separator)) return null
        return target.takeIf { it.exists() && it.isFile }
    }

    fun guessMimeType(fileName: String): String = when {
        fileName.endsWith(".m3u8", true) -> "application/vnd.apple.mpegurl; charset=utf-8"
        fileName.endsWith(".ts", true) -> "video/mp2t"
        fileName.endsWith(".m4s", true) -> "video/iso.segment"
        fileName.endsWith(".mp4", true) -> "video/mp4"
        fileName.endsWith(".jpg", true) || fileName.endsWith(".jpeg", true) -> "image/jpeg"
        fileName.endsWith(".png", true) -> "image/png"
        fileName.endsWith(".webp", true) -> "image/webp"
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
                if (skipped <= 0L) { if (input.read() < 0) return; skipLeft -= 1L } else skipLeft -= skipped
            }
            val buf = ByteArray(16 * 1024)
            var left = length
            while (left > 0L) {
                val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
                if (n <= 0) break
                out.write(buf, 0, n); left -= n
            }
        }
        out.flush()
    }

    fun shutdown() {
        activeTasks.keys.forEach { stopReasons[it] = StopReason.PAUSE }
        cancelFlags.values.forEach { it.set(true) }
        taskExecutor.shutdownNow()
        OfflineDownloadService.update(appContext, 0)
    }

    private data class ByteRange(val offset: Long, val length: Long)
    private data class UrlJob(val url: String, val localName: String, val range: ByteRange? = null)

    private fun parseByteRangeSpec(raw: String): Pair<Long, Long?>? {
        val match = BYTE_RANGE_REGEX.matchEntire(raw.trim()) ?: return null
        val len = match.groupValues[1].toLongOrNull() ?: return null
        if (len <= 0L) return null
        return len to match.groupValues[2].takeIf { it.isNotEmpty() }?.toLongOrNull()
    }

    private fun extractLocalPlaylistId(url: String): String? {
        val parsed = url.toHttpUrlOrNull() ?: return null
        val prefix = "/__panda/playlist/$sessionKey/"
        if (parsed.host != "127.0.0.1" || !parsed.encodedPath.startsWith(prefix) || !parsed.encodedPath.endsWith(".m3u8")) return null
        return parsed.encodedPath.removePrefix(prefix).removeSuffix(".m3u8").takeIf { it.isNotEmpty() }
    }

    private fun downloadThumb(posterUrl: String, dest: File): Boolean = try {
        val req = Request.Builder().url(posterUrl)
            .header("Referer", "https://movie.douban.com/")
            .header("User-Agent", "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36")
            .header("Accept", "image/webp,image/apng,image/*,*/*;q=0.8").build()
        val tmp = File(dest.parentFile, "${dest.name}.part")
        thumbClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return false
            val body = resp.body ?: return false
            var written = 0L
            body.byteStream().use { input ->
                FileOutputStream(tmp).use { output ->
                    val buf = ByteArray(8 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        written += n
                        if (written > MAX_THUMB_BYTES) { tmp.delete(); return false }
                        output.write(buf, 0, n)
                    }
                    output.flush()
                }
            }
            if (written <= 0L) { tmp.delete(); return false }
        }
        if (dest.exists()) dest.delete()
        if (!tmp.renameTo(dest)) { tmp.copyTo(dest, overwrite = true); tmp.delete() }
        true
    } catch (_: Exception) { false }

    private fun downloadHls(
        taskId: String, taskDir: File, entryUrl: String, playlistSnapshot: String?,
        headers: Map<String, String>, cancelFlag: AtomicBoolean, isResume: Boolean,
    ): String {
        val savedManifestFile = File(taskDir, "source.m3u8")
        val savedUrlFile = File(taskDir, "source.url")
        val (playlistUrl, text) = if (isResume && savedManifestFile.exists() && savedUrlFile.exists()) {
            savedUrlFile.readText(Charsets.UTF_8).trim() to savedManifestFile.readText(Charsets.UTF_8)
        } else {
            val resolved = resolveMediaPlaylist(taskId, entryUrl, playlistSnapshot, headers, cancelFlag)
            savedUrlFile.writeText(resolved.first, Charsets.UTF_8)
            savedManifestFile.writeText(resolved.second, Charsets.UTF_8)
            resolved
        }

        val baseHttpUrl = playlistUrl.toHttpUrlOrNull() ?: throw IOException("清單錯誤：播放清單網址無效")
        val uriPattern = Regex("""URI="([^"]+)"""")
        val mapRangePattern = Regex("""BYTERANGE="([^"]+)"""")
        val stripMapRangeTrailing = Regex("""\s*,\s*BYTERANGE="[^"]+"""")
        val stripMapRangeLeading = Regex("""BYTERANGE="[^"]+"\s*,\s*""")
        val segExt = if (text.contains("#EXT-X-MAP:")) "m4s" else "ts"
        val assetMap = LinkedHashMap<String, String>()
        val keyJobs = mutableListOf<UrlJob>()
        val segJobs = mutableListOf<UrlJob>()
        val rewritten = mutableListOf<String>()
        var pendingByteRange: Pair<Long, Long?>? = null
        val lastEndByUrl = HashMap<String, Long>()
        var totalDurationSec = 0.0

        for (raw in text.lineSequence()) {
            val line = raw.trim()
            if (line.isEmpty()) continue
            if (line.startsWith("#EXTINF:")) {
                EXTINF_REGEX.find(line)?.groupValues?.get(1)?.toDoubleOrNull()?.let { if (it.isFinite() && it > 0.0) totalDurationSec += it }
                rewritten.add(line); continue
            }
            if (line.startsWith("#EXT-X-BYTERANGE:")) {
                val spec = line.removePrefix("#EXT-X-BYTERANGE:")
                pendingByteRange = parseByteRangeSpec(spec) ?: throw IOException("清單錯誤：無法解析 BYTERANGE（$spec）")
                continue
            }
            if (line.startsWith("#EXT-X-KEY:")) {
                rewritten.add(uriPattern.replace(line) { m ->
                    val absUrl = baseHttpUrl.resolve(m.groupValues[1])?.toString() ?: throw IOException("清單錯誤：金鑰網址無效")
                    val localName = assetMap.getOrPut("KEY:$absUrl") {
                        "key_${keyJobs.size}.bin".also { keyJobs.add(UrlJob(absUrl, it, null)) }
                    }
                    """URI="$localName""""
                }); continue
            }
            if (line.startsWith("#EXT-X-MAP:")) {
                val mapRange = mapRangePattern.find(line)?.groupValues?.get(1)?.let { spec ->
                    val p = parseByteRangeSpec(spec) ?: throw IOException("清單錯誤：無法解析 MAP BYTERANGE（$spec）")
                    ByteRange(p.second ?: 0L, p.first)
                }
                rewritten.add(uriPattern.replace(line) { m ->
                    val absUrl = baseHttpUrl.resolve(m.groupValues[1])?.toString() ?: throw IOException("清單錯誤：初始化片段網址無效")
                    val localName = assetMap.getOrPut("MAP:$absUrl@${mapRange?.offset ?: -1}@${mapRange?.length ?: -1}") {
                        "init_${keyJobs.size}.mp4".also { keyJobs.add(UrlJob(absUrl, it, mapRange)) }
                    }
                    """URI="$localName""""
                }.replace(stripMapRangeTrailing, "").replace(stripMapRangeLeading, "")); continue
            }
            if (line.startsWith("#")) { if (line.startsWith("#EXT")) rewritten.add(line); continue }

            val absUrl = baseHttpUrl.resolve(line)?.toString() ?: throw IOException("清單錯誤：分片網址無效")
            val segRange = pendingByteRange?.let { (len, expOff) ->
                val off = expOff ?: (lastEndByUrl[absUrl] ?: 0L)
                lastEndByUrl[absUrl] = off + len
                ByteRange(off, len)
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
            throwIfStopped(taskId, cancelFlag)
            val dest = File(taskDir, job.localName)
            if (isResume && dest.exists() && dest.length() > 0L) totalBytes.addAndGet(dest.length())
            else totalBytes.addAndGet(downloadWithRetry(job.url, dest, headers, taskId, cancelFlag, job.range, "金鑰/初始化", false))
        }

        val totalSegs = segJobs.size
        val doneSegs = AtomicInteger(0)
        val pendingSegs = mutableListOf<Pair<Int, UrlJob>>()
        for (i in segJobs.indices) {
            val job = segJobs[i]
            val f = File(taskDir, job.localName)
            if (isResume && f.exists() && f.length() > 0L) {
                doneSegs.incrementAndGet(); totalBytes.addAndGet(f.length())
            } else pendingSegs.add(i to job)
        }
        updateTask(taskId, "downloading", doneSegs.get(), totalSegs, totalBytes.get(), "", "", duration = if (totalDurationSec > 0.0) totalDurationSec else null)

        if (pendingSegs.isNotEmpty()) {
            val nextIdx = AtomicInteger(0)
            val firstError = AtomicReference<Exception?>(null)
            val workerCount = minOf(maxSegmentsPerTask, pendingSegs.size)
            val segPool = Executors.newFixedThreadPool(workerCount) { r -> Thread(r, "panda-offline-seg").apply { isDaemon = true } }
            try {
                val workers = (0 until workerCount).map {
                    segPool.submit {
                        try {
                            while (!cancelFlag.get() && firstError.get() == null) {
                                val pos = nextIdx.getAndIncrement()
                                if (pos >= pendingSegs.size) break
                                val (origIdx, job) = pendingSegs[pos]
                                val bytes = downloadWithRetry(job.url, File(taskDir, job.localName), headers, taskId, cancelFlag, job.range, "分片 ${origIdx + 1}/$totalSegs", false)
                                val totalSoFar = totalBytes.addAndGet(bytes)
                                val doneNow = doneSegs.incrementAndGet()
                                if ((doneNow == totalSegs || doneNow % 5 == 0) && !cancelFlag.get()) {
                                    updateTask(taskId, "downloading", doneNow, totalSegs, totalSoFar, "", "")
                                }
                            }
                        } catch (e: Exception) { firstError.compareAndSet(null, e); cancelFlag.set(true) }
                    }
                }
                workers.forEach { it.get() }
            } finally { segPool.shutdownNow() }
            firstError.get()?.let { throwIfStopped(taskId, cancelFlag); throw it }
        }

        throwIfStopped(taskId, cancelFlag)
        File(taskDir, "playlist.m3u8").writeText(rewritten.joinToString("\n") + "\n", Charsets.UTF_8)
        savedManifestFile.delete(); savedUrlFile.delete()
        updateTask(taskId, "completed", totalSegs, totalSegs, totalBytes.get(), "playlist.m3u8", "", duration = if (totalDurationSec > 0.0) totalDurationSec else null)
        return "playlist.m3u8"
    }

    private fun resolveMediaPlaylist(
        taskId: String, startUrl: String, initialBody: String?, headers: Map<String, String>, cancelFlag: AtomicBoolean,
    ): Pair<String, String> {
        var currentUrl = startUrl
        var pendingBody = initialBody
        repeat(4) {
            throwIfStopped(taskId, cancelFlag)
            val (finalUrl, body) = if (pendingBody != null) {
                val snap = pendingBody!!; pendingBody = null; currentUrl to snap
            } else fetchTextWithRetry(taskId, currentUrl, headers, cancelFlag)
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
                    if (bw >= bestBw) { bestBw = bw; bestUrl = base.resolve(next)?.toString() }
                    break
                }
            }
            currentUrl = bestUrl ?: throw IOException("清單錯誤：主播放清單沒有可用畫質")
        }
        throw IOException("清單錯誤：播放清單跳轉層數過多")
    }

    private fun buildRequest(url: String, headers: Map<String, String>, range: ByteRange? = null, openStart: Long? = null): Request {
        val builder = Request.Builder().url(url)
        headers.forEach { (k, v) -> if (v.isNotEmpty()) builder.header(k, v) }
        if (range != null) {
            builder.header("Range", "bytes=${range.offset}-${range.offset + range.length - 1}")
            builder.header("Accept-Encoding", "identity")
        } else if (openStart != null && openStart > 0L) {
            builder.header("Range", "bytes=$openStart-")
            builder.header("Accept-Encoding", "identity")
        }
        return builder.build()
    }

    private fun fetchTextWithRetry(taskId: String, url: String, headers: Map<String, String>, cancelFlag: AtomicBoolean): Pair<String, String> {
        var lastError: Exception? = null
        repeat(2) { attempt ->
            throwIfStopped(taskId, cancelFlag)
            try {
                playlistClient.newCall(buildRequest(url, headers)).execute().use { resp ->
                    if (!resp.isSuccessful) throw HttpStatusException(resp.code, "清單錯誤：HTTP ${resp.code}")
                    return resp.request.url.toString() to (resp.body?.string() ?: throw IOException("清單錯誤：空白播放清單"))
                }
            } catch (e: PausedException) { throw e }
            catch (e: CancelledException) { throw e }
            catch (e: HttpStatusException) { lastError = e; if (e.code !in RETRYABLE_HTTP_CODES || attempt >= 1) throw e }
            catch (e: Exception) { lastError = IOException("清單錯誤：${e.message ?: "連線失敗"}"); if (attempt >= 1) throw lastError!! }
            sleepBackoff(taskId, attempt)
        }
        throw lastError ?: IOException("清單錯誤：下載失敗")
    }

    private fun downloadWithRetry(
        url: String, dest: File, headers: Map<String, String>, taskId: String,
        cancelFlag: AtomicBoolean, range: ByteRange?, label: String, allowResumeMp4: Boolean,
    ): Long {
        var lastError: Exception? = null
        repeat(5) { attempt ->
            throwIfStopped(taskId, cancelFlag)
            try { return downloadFileAtomic(url, dest, headers, taskId, cancelFlag, range, label, allowResumeMp4) }
            catch (e: PausedException) { throw e }
            catch (e: CancelledException) { throw e }
            catch (e: HttpStatusException) { lastError = e; if (e.code !in RETRYABLE_HTTP_CODES || attempt >= 4) throw e }
            catch (e: Exception) { lastError = IOException("$label：${e.message ?: "下載失敗"}"); if (attempt >= 4) throw lastError!! }
            sleepBackoff(taskId, attempt)
        }
        throw lastError ?: IOException("$label：下載失敗")
    }

    private fun sleepBackoff(taskId: String, attempt: Int) {
        try { Thread.sleep(800L * (attempt + 1)) }
        catch (_: InterruptedException) {
            if (stopReasons[taskId] == StopReason.PAUSE) throw PausedException()
            throw CancelledException()
        }
    }

    private fun downloadFileAtomic(
        url: String, dest: File, headers: Map<String, String>, taskId: String,
        cancelFlag: AtomicBoolean, range: ByteRange?, label: String, allowResumeMp4: Boolean,
    ): Long {
        val tmp = File(dest.parentFile, "${dest.name}.part")
        val existingLen = if (allowResumeMp4 && range == null && tmp.exists() && tmp.length() > 0L) tmp.length() else 0L
        var total = 0L
        var keepPartOnPause = false
        try {
            httpClient.newCall(buildRequest(url, headers, range, if (existingLen > 0L) existingLen else null)).execute().use { resp ->
                if (!resp.isSuccessful) throw HttpStatusException(resp.code, "$label：HTTP ${resp.code}")
                val body = resp.body ?: throw IOException("$label：空白回應內容")
                val appending = existingLen > 0L && resp.code == 206
                total = if (appending) existingLen else 0L
                keepPartOnPause = allowResumeMp4 && range == null
                body.byteStream().use { input ->
                    val buf = ByteArray(16 * 1024)
                    val sliceLimit = if (range != null && resp.code == 200) {
                        var skipLeft = range.offset
                        while (skipLeft > 0L) {
                            throwIfStopped(taskId, cancelFlag)
                            val n = input.read(buf, 0, minOf(buf.size.toLong(), skipLeft).toInt())
                            if (n <= 0) throw IOException("$label：偏移量超出檔案範圍")
                            skipLeft -= n
                        }
                        range.length
                    } else Long.MAX_VALUE

                    FileOutputStream(tmp, appending).use { output ->
                        var remaining = sliceLimit
                        var lastReported = total
                        while (remaining > 0L) {
                            throwIfStopped(taskId, cancelFlag)
                            val n = input.read(buf, 0, minOf(buf.size.toLong(), remaining).toInt())
                            if (n <= 0) break
                            output.write(buf, 0, n); total += n
                            if (remaining != Long.MAX_VALUE) remaining -= n
                            if (allowResumeMp4 && total - lastReported >= 512 * 1024L) {
                                lastReported = total
                                if (!cancelFlag.get()) updateTask(taskId, "downloading", 0, 1, total, "", "")
                            }
                        }
                        output.flush()
                    }
                }
            }
            if (total == 0L) throw IOException("$label：內容為空")
            if (dest.exists()) dest.delete()
            if (!tmp.renameTo(dest)) { tmp.copyTo(dest, overwrite = true); tmp.delete() }
            return total
        } catch (e: PausedException) {
            if (!keepPartOnPause) tmp.delete() else if (total > 0L) updateTask(taskId, "paused", 0, 1, total, "", "")
            throw e
        } catch (e: Exception) { tmp.delete(); throw e }
    }

    private fun throwIfStopped(taskId: String, flag: AtomicBoolean) {
        if (flag.get() || Thread.currentThread().isInterrupted) {
            if (stopReasons[taskId] == StopReason.PAUSE) throw PausedException()
            throw CancelledException()
        }
    }

    private fun sanitizeId(raw: String): String {
        val clean = raw.replace(Regex("""[^a-zA-Z0-9._-]"""), "_").replace("..", "_").take(80)
        return if (clean.isEmpty() || clean == ".") "task_${System.currentTimeMillis()}" else clean
    }

    private fun findTask(taskId: String): JsonObject? = synchronized(indexLock) {
        val arr = readIndexLocked()
        for (i in 0 until arr.size()) {
            val obj = arr[i].asJsonObject
            if (obj.get("taskId")?.asString == taskId) return obj
        }
        null
    }

    private fun readIndexLocked(): JsonArray {
        if (!indexFile.exists()) return JsonArray()
        return try { JsonParser.parseString(indexFile.readText(Charsets.UTF_8)).asJsonArray } catch (_: Exception) { JsonArray() }
    }

    private fun writeIndexLocked(arr: JsonArray) {
        val tmp = File(rootDir, "index.json.tmp")
        tmp.writeText(gson.toJson(arr), Charsets.UTF_8)
        if (indexFile.exists()) indexFile.delete()
        if (!tmp.renameTo(indexFile)) { tmp.copyTo(indexFile, overwrite = true); tmp.delete() }
    }

    private fun upsertTask(item: JsonObject) {
        val taskId = item.get("taskId").asString
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                if (arr[i].asJsonObject.get("taskId")?.asString == taskId) { arr.set(i, item); writeIndexLocked(arr); return }
            }
            arr.add(item); writeIndexLocked(arr)
        }
    }

    private fun updateTaskStatus(taskId: String, status: String, error: String) {
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString == taskId) {
                    obj.addProperty("status", status); obj.addProperty("error", error)
                    obj.addProperty("updatedAt", System.currentTimeMillis()); writeIndexLocked(arr); return
                }
            }
        }
    }

    private fun updateTask(
        taskId: String, status: String, done: Int, total: Int, bytes: Long,
        localEntry: String, error: String, duration: Double? = null, hasThumb: Boolean? = null,
    ) {
        synchronized(indexLock) {
            val arr = readIndexLocked()
            for (i in 0 until arr.size()) {
                val obj = arr[i].asJsonObject
                if (obj.get("taskId")?.asString == taskId) {
                    obj.addProperty("status", status); obj.addProperty("done", done)
                    obj.addProperty("total", total); obj.addProperty("bytes", bytes)
                    if (localEntry.isNotEmpty()) obj.addProperty("localEntry", localEntry)
                    if (duration != null) obj.addProperty("duration", duration)
                    if (hasThumb != null) obj.addProperty("hasThumb", hasThumb)
                    obj.addProperty("error", error); obj.addProperty("updatedAt", System.currentTimeMillis())
                    if (status == "completed" && (obj.get("completedAt")?.asLong ?: 0L) <= 0L) obj.addProperty("completedAt", System.currentTimeMillis())
                    obj.addProperty("needsSwitch", status == "failed")
                    writeIndexLocked(arr); return
                }
            }
        }
    }

    private class PausedException : RuntimeException()
    private class CancelledException : RuntimeException()
    private class HttpStatusException(val code: Int, message: String) : IOException(message)

    companion object {
        private const val DEFAULT_MAX_TASKS = 2
        private const val DEFAULT_MAX_SEGMENTS = 4
        private const val MAX_ALLOWED_TASKS = 4
        private const val MAX_ALLOWED_SEGMENTS = 8
        private const val MAX_SEGMENTS = 10_000
        private const val MAX_THUMB_BYTES = 2L * 1024 * 1024
        private val BYTE_RANGE_REGEX = Regex("""^(\d+)(?:@(\d+))?$""")
        private val EXTINF_REGEX = Regex("""^#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)""")
        private val RETRYABLE_HTTP_CODES = setOf(408, 429, 502, 503, 504)
    }
}
