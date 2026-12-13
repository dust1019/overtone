package us.acekor.mymusic;

import androidx.media3.common.C;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.CacheEvictor;
import androidx.media3.datasource.cache.CacheSpan;
import androidx.media3.datasource.cache.SimpleCache;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

@UnstableApi
final class OfflineCacheEvictor implements CacheEvictor {
    private final Map<String, Long> lastAccess = new HashMap<>();
    private final LongSupplier limit;
    private final Supplier<String> protectedKey;
    private final Consumer<String> onEvicted;

    OfflineCacheEvictor(LongSupplier limit, Supplier<String> protectedKey, Consumer<String> onEvicted) {
        this.limit = limit;
        this.protectedKey = protectedKey;
        this.onEvicted = onEvicted;
    }

    void trim(SimpleCache cache) {
        // SimpleCache calls the evictor while holding its own monitor.
        synchronized (cache) {
            evict(cache, null, 0);
        }
    }

    private void evict(Cache cache, String writing, long incoming) {
        while (cache.getCacheSpace() > limit.getAsLong() - incoming) {
            String playing = protectedKey.get();
            String oldest = lastAccess.entrySet().stream()
                .filter(entry -> !entry.getKey().equals(playing) && !entry.getKey().equals(writing))
                .min(Comparator.<Map.Entry<String, Long>>comparingLong(Map.Entry::getValue)
                    .thenComparing(Map.Entry::getKey))
                .map(Map.Entry::getKey).orElse(null);
            if (oldest == null) return;
            cache.removeResource(oldest);
            lastAccess.remove(oldest);
            onEvicted.accept(oldest);
        }
    }

    @Override
    public boolean requiresCacheSpanTouches() {
        return true;
    }

    @Override
    public void onCacheInitialized() {}

    @Override
    public void onStartFile(Cache cache, String key, long position, long length) {
        evict(cache, key, length == C.LENGTH_UNSET ? 0 : length);
    }

    @Override
    public void onSpanAdded(Cache cache, CacheSpan span) {
        lastAccess.merge(span.key, span.lastTouchTimestamp, Math::max);
        evict(cache, span.key, 0);
    }

    @Override
    public void onSpanRemoved(Cache cache, CacheSpan span) {
        if (cache.getCachedSpans(span.key).isEmpty()) lastAccess.remove(span.key);
    }

    @Override
    public void onSpanTouched(Cache cache, CacheSpan oldSpan, CacheSpan newSpan) {
        lastAccess.merge(newSpan.key, newSpan.lastTouchTimestamp, Math::max);
    }
}
