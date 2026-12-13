package us.acekor.mymusic;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.CacheWriter;
import androidx.media3.datasource.cache.SimpleCache;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;
import okhttp3.Call;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

@androidx.media3.common.util.UnstableApi
final class OfflineCache {
    private static final long GB = 1024L * 1024 * 1024;
    static final long MAX_LIMIT_BYTES = 20L * GB;

    enum SaveResult { SAVED, ALREADY_SAVED, AUTH_REQUIRED, TRACK_UNAVAILABLE, DISCONNECTED, CACHE_LIMIT, CANCELLED, FAILED }

    private record Transfer(long sessionRevision, Runnable cancel) {}

    private final MyMusicApplication app;
    private final SharedPreferences index;
    private final SharedPreferences settings;
    private final OfflineCacheEvictor evictor;
    private volatile long limitBytes;
    private volatile String protectedKey;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean maintenance = new AtomicBoolean();
    private final AtomicBoolean refreshScheduled = new AtomicBoolean();
    private final AtomicInteger cacheGeneration = new AtomicInteger();
    private volatile Transfer activeTransfer;
    private SimpleCache cache;

    OfflineCache(MyMusicApplication app) {
        this.app = app;
        index = app.getSharedPreferences("offline_index", Context.MODE_PRIVATE);
        settings = app.getSharedPreferences("offline_cache_settings", Context.MODE_PRIVATE);
        int saved = settings.getInt("limitGb", 2);
        limitBytes = (validLimit(saved) ? saved : 2) * GB;
        evictor = new OfflineCacheEvictor(() -> limitBytes, () -> protectedKey,
            key -> index.edit().remove(key).apply());
    }

    private static boolean validLimit(int gigabytes) {
        return gigabytes == 2 || gigabytes == 5 || gigabytes == 10 || gigabytes == 20;
    }

    private synchronized SimpleCache cache() {
        if (cache == null) {
            cache = new SimpleCache(
                app.getDir("offline_audio", Context.MODE_PRIVATE),
                evictor,
                new StandaloneDatabaseProvider(app)
            );
        }
        return cache;
    }

    CacheDataSource.Factory dataSources(boolean offlineOnly) {
        CacheDataSource.Factory factory = new CacheDataSource.Factory().setCache(cache()).setCacheWriteDataSinkFactory(null);
        return offlineOnly ? factory : factory.setUpstreamDataSourceFactory(new OkHttpDataSource.Factory(app.network.client))
            .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
    }

    private CacheDataSource.Factory writerSource(long sessionRevision) {
        return new CacheDataSource.Factory().setCache(cache())
            .setUpstreamDataSourceFactory(new OkHttpDataSource.Factory(request -> app.network.client.newCall(
                request.newBuilder().tag(Long.class, sessionRevision).build())))
            .setFlags(CacheDataSource.FLAG_BLOCK_ON_CACHE);
    }

    private boolean canStore(NativeTrack track) {
        return track.cacheable() && track.sizeBytes() <= limitBytes;
    }

    private boolean roomFor(NativeTrack track) {
        String playing = protectedKey;
        if (playing == null || playing.equals(track.cacheKey())) return true;
        long playingBytes = cache().getCachedSpans(playing).stream().mapToLong(span -> span.length).sum();
        return playingBytes + track.sizeBytes() <= limitBytes;
    }

    private SaveResult interrupted(int generation, long sessionRevision) {
        if (generation != cacheGeneration.get() || maintenance.get() || sessionRevision != app.network.sessionRevision()) {
            return SaveResult.CANCELLED;
        }
        return app.hasSession() ? null : SaveResult.AUTH_REQUIRED;
    }

    void save(String id, long sessionRevision, Consumer<SaveResult> finished) {
        int generation = cacheGeneration.get();
        worker.execute(() -> {
            SaveResult result;
            try {
                result = save(id, generation, sessionRevision);
            } catch (IOException | JSONException | IllegalArgumentException | IllegalStateException failure) {
                result = interrupted(generation, sessionRevision);
                if (result == null) result = app.isOnline() ? SaveResult.FAILED : SaveResult.DISCONNECTED;
            }
            finished.accept(result);
        });
    }

    private SaveResult save(String id, int generation, long sessionRevision) throws IOException, JSONException {
        SaveResult blocked = interrupted(generation, sessionRevision);
        if (blocked != null) return blocked;
        String owner = app.network.currentUserId();
        if (owner == null) return SaveResult.AUTH_REQUIRED;
        String path = "/api/v1/tracks/" + id;
        Request request = new Request.Builder().url(app.network.apiUrl(path)).tag(Long.class, sessionRevision)
            .header("Accept", "application/json").build();
        Call lookup = app.network.client.newCall(request);
        activeTransfer = new Transfer(sessionRevision, lookup::cancel);
        NativeTrack track;
        try {
            blocked = interrupted(generation, sessionRevision);
            if (blocked != null) return blocked;
            try (Response response = lookup.execute()) {
                if (response.code() == 401 || response.code() == 403) return SaveResult.AUTH_REQUIRED;
                if (response.code() == 404) return SaveResult.TRACK_UNAVAILABLE;
                if (!response.isSuccessful() || response.body() == null) return SaveResult.FAILED;
                track = NativeTrack.fromCatalog(new JSONObject(response.body().string()), id, path, app.network);
            }
        } finally {
            activeTransfer = null;
        }
        blocked = interrupted(generation, sessionRevision);
        if (blocked != null) return blocked;
        if (track.sizeBytes() > limitBytes) return SaveResult.CACHE_LIMIT;
        if (!track.cacheable()) return SaveResult.TRACK_UNAVAILABLE;
        boolean alreadyCached = isComplete(track);
        if (alreadyCached && indexedComplete(track)) {
            return SaveResult.ALREADY_SAVED;
        }
        if (!alreadyCached) {
            if (!app.isOnline()) return SaveResult.DISCONNECTED;
            if (!roomFor(track)) return SaveResult.CACHE_LIMIT;
            if (!remember(track, false, owner)) return SaveResult.FAILED;
        }
        if (complete(track, generation, sessionRevision)) {
            blocked = interrupted(generation, sessionRevision);
            if (blocked != null) return blocked;
            return alreadyCached ? SaveResult.ALREADY_SAVED : SaveResult.SAVED;
        }
        blocked = interrupted(generation, sessionRevision);
        if (blocked != null) return blocked;
        if (!app.isOnline()) return SaveResult.DISCONNECTED;
        return roomFor(track) ? SaveResult.FAILED : SaveResult.CACHE_LIMIT;
    }

    void protect(String key) {
        String previous = protectedKey;
        if (Objects.equals(previous, key)) return;
        protectedKey = key;
        if (previous != null) {
            worker.execute(() -> {
                SimpleCache instance = cache();
                if (instance.getCacheSpace() > limitBytes) {
                    evictor.trim(instance);
                    app.offlineChanged();
                }
                resumePending();
            });
        }
    }

    void trackFinished(NativeTrack track) {
        if (!canStore(track) || maintenance.get()) return;
        int generation = cacheGeneration.get();
        long sessionRevision = app.network.sessionRevision();
        worker.execute(() -> {
            if (interrupted(generation, sessionRevision) != null) {
                return;
            }
            try {
                if (indexedComplete(track) && isComplete(track)) {
                    return;
                }
                if (!index.contains(track.cacheKey())) remember(track, false, null);
                complete(track, generation, sessionRevision);
            } catch (JSONException ignored) {
                index.edit().remove(track.cacheKey()).apply();
            }
        });
    }

    void resumePending() {
        if (maintenance.get() || !app.hasSession() || !app.isOnline() || !refreshScheduled.compareAndSet(false, true)) {
            return;
        }
        int generation = cacheGeneration.get();
        long sessionRevision = app.network.sessionRevision();
        String owner = app.network.currentUserId();
        worker.execute(() -> {
            try {
                for (Map.Entry<String, ?> item : index.getAll().entrySet()) {
                    if (interrupted(generation, sessionRevision) != null || !app.isOnline()) {
                        break;
                    }
                    try {
                        JSONObject entry = new JSONObject((String) item.getValue());
                        String pendingOwner = entry.optString("ownerId");
                        if (!entry.optBoolean("complete") && (pendingOwner.isEmpty() || pendingOwner.equals(owner))) {
                            complete(NativeTrack.read(entry.getJSONObject("track"), app.network), generation, sessionRevision);
                        }
                    } catch (JSONException | IllegalArgumentException ignored) {
                        index.edit().remove(item.getKey()).apply();
                    }
                }
            } finally {
                refreshScheduled.set(false);
                if (sessionRevision != app.network.sessionRevision()) resumePending();
            }
        });
    }

    void cancelPendingWrites() {
        Transfer transfer = activeTransfer;
        if (transfer != null) transfer.cancel().run();
    }

    void cancelStaleSessionWrites() {
        Transfer transfer = activeTransfer;
        if (transfer != null && transfer.sessionRevision() != app.network.sessionRevision()) transfer.cancel().run();
    }

    void setLimit(int gigabytes, Consumer<Boolean> finished) {
        if (!validLimit(gigabytes)) {
            finished.accept(false);
            return;
        }
        maintain(() -> {
            if (!settings.edit().putInt("limitGb", gigabytes).commit()) return false;
            limitBytes = gigabytes * GB;
            evictor.trim(cache());
            return true;
        }, finished, true);
    }

    void clear(Consumer<Boolean> finished) {
        maintain(() -> {
            SimpleCache instance = cache();
            for (String key : instance.getKeys()) instance.removeResource(key);
            return index.edit().clear().commit() && instance.getCacheSpace() == 0;
        }, finished, false);
    }

    void remove(String id, long sessionRevision, Consumer<Boolean> finished) {
        worker.execute(() -> {
            boolean success = false;
            try {
                if (!app.hasSession() || sessionRevision != app.network.sessionRevision()) return;
                SimpleCache instance = cache();
                // The library shows one row per song, even when several revisions have cached bytes.
                String prefix = id + ":";
                Set<String> keys = new HashSet<>(instance.getKeys());
                keys.addAll(index.getAll().keySet());
                String playingKey = protectedKey;
                if (playingKey != null && playingKey.startsWith(prefix)) return;
                SharedPreferences.Editor editor = index.edit();
                for (String key : keys) {
                    if (!key.startsWith(prefix)) continue;
                    instance.removeResource(key);
                    if (!instance.getCachedSpans(key).isEmpty()) return;
                    editor.remove(key);
                }
                success = editor.commit();
            } catch (IllegalStateException ignored) {
                // The caller can retry if the cache cannot be accessed.
            } finally {
                app.offlineChanged();
                finished.accept(success);
            }
        });
    }

    private void maintain(java.util.function.BooleanSupplier operation, Consumer<Boolean> finished, boolean resume) {
        if (!maintenance.compareAndSet(false, true)) {
            finished.accept(false);
            return;
        }
        cacheGeneration.incrementAndGet();
        cancelPendingWrites();
        worker.execute(() -> {
            boolean success = false;
            try {
                success = operation.getAsBoolean();
            } catch (IllegalStateException ignored) {
                // Report the failure to settings instead of leaving the operation pending.
            } finally {
                maintenance.set(false);
                app.offlineChanged();
                finished.accept(success);
                if (resume) resumePending();
            }
        });
    }

    JSONObject snapshot() throws JSONException {
        JSONArray tracks = new JSONArray();
        List<JSONObject> completeTracks = new ArrayList<>();
        long usedBytes = 0;
        if (app.hasSession()) {
            for (Map.Entry<String, ?> item : index.getAll().entrySet()) {
                try {
                    JSONObject entry = new JSONObject((String) item.getValue());
                    if (!entry.optBoolean("complete")) {
                        continue;
                    }
                    NativeTrack track = NativeTrack.read(entry.getJSONObject("track"), app.network);
                    if (isComplete(track)) {
                        completeTracks.add(entry);
                    } else {
                        discardUnchanged(item.getKey(), item.getValue());
                    }
                } catch (JSONException | IllegalArgumentException ignored) {
                    discardUnchanged(item.getKey(), item.getValue());
                }
            }
            completeTracks.sort(Comparator.comparingLong(
                (JSONObject entry) -> entry.optLong("completedAt")).reversed());
            Set<String> shown = new HashSet<>();
            for (JSONObject entry : completeTracks) {
                JSONObject track = entry.getJSONObject("track");
                if (shown.add(track.getString("id"))) tracks.put(track);
            }
            usedBytes = cache().getCacheSpace();
        }
        return new JSONObject().put("tracks", tracks).put("usedBytes", usedBytes).put("limitBytes", limitBytes)
            .put("limitGb", limitBytes / GB).put("playingOffline", protectedKey != null);
    }

    boolean isComplete(NativeTrack track) {
        return track.cacheable() && cache().isCached(track.cacheKey(), 0, track.sizeBytes());
    }

    private boolean indexedComplete(NativeTrack track) {
        String key = track.cacheKey();
        String entry = index.getString(key, null);
        if (entry == null) return false;
        try {
            return new JSONObject(entry).optBoolean("complete");
        } catch (JSONException invalid) {
            index.edit().remove(key).apply();
            return false;
        }
    }

    private boolean complete(NativeTrack track, int generation, long sessionRevision) throws JSONException {
        if (!canStore(track) || interrupted(generation, sessionRevision) != null) return false;
        if (!isComplete(track)) {
            if (!app.isOnline() || !roomFor(track)) return false;
            DataSpec request = new DataSpec.Builder()
                .setUri(Uri.parse(app.network.apiUrl(track.streamPath()).toString()))
                .setKey(track.cacheKey())
                .setLength(track.sizeBytes())
                .setFlags(DataSpec.FLAG_ALLOW_CACHE_FRAGMENTATION)
                .build();
            CacheWriter writer = new CacheWriter(writerSource(sessionRevision).createDataSourceForDownloading(), request, null, null);
            activeTransfer = new Transfer(sessionRevision, writer::cancel);
            try {
                if (interrupted(generation, sessionRevision) == null) {
                    writer.cache();
                }
            } catch (IOException ignored) {
                // Keep the pending index entry and resume the remaining byte ranges after reconnection.
            } finally {
                activeTransfer = null;
            }
        }
        if (cache().getCacheSpace() > limitBytes) evictor.trim(cache());
        if (interrupted(generation, sessionRevision) != null || !isComplete(track) || !remember(track, true, null)) return false;
        removeOlderRevision(track);
        app.offlineChanged();
        return true;
    }

    private boolean remember(NativeTrack track, boolean complete, String owner) throws JSONException {
        JSONObject entry = new JSONObject().put("track", track.toJson())
            .put("complete", complete).put("ownerId", owner).put("completedAt", System.currentTimeMillis());
        String key = track.cacheKey();
        synchronized (index) {
            String previous = index.getString(key, null);
            if (index.edit().putString(key, entry.toString()).commit()) return true;
            index.edit().putString(key, previous).apply();
            return false;
        }
    }

    private void discardUnchanged(String key, Object expected) {
        synchronized (index) {
            if (Objects.equals(expected, index.getString(key, null))) index.edit().remove(key).apply();
        }
    }

    private void removeOlderRevision(NativeTrack track) {
        for (Map.Entry<String, ?> item : index.getAll().entrySet()) {
            if (item.getKey().equals(track.cacheKey()) || item.getKey().equals(protectedKey)) continue;
            try {
                JSONObject entry = new JSONObject((String) item.getValue());
                if (entry.getJSONObject("track").optString("id").equals(track.id())) {
                    index.edit().remove(item.getKey()).apply();
                    cache().removeResource(item.getKey());
                }
            } catch (JSONException ignored) { }
        }
    }
}
