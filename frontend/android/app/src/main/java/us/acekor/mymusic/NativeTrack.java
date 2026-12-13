package us.acekor.mymusic;

import android.net.Uri;
import android.os.Bundle;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import org.json.JSONException;
import org.json.JSONObject;

record NativeTrack(
    String id,
    String title,
    String artist,
    String artworkPath,
    String streamPath,
    boolean local,
    String provider,
    String mediaRevision,
    long sizeBytes,
    long durationMs,
    String format,
    Boolean lossless
) {
    static NativeTrack read(JSONObject json, NativeNetwork network) throws JSONException {
        String id = json.getString("id");
        String title = json.getString("title");
        String source = json.getString("source");
        String streamPath = json.getString("streamPath");
        String artwork = json.optString("artworkPath");
        if (id.trim().isEmpty() || title.trim().isEmpty() || !source.equals("local") && !source.equals("online")) {
            throw new IllegalArgumentException("歌曲信息不完整");
        }
        network.apiUrl(streamPath);
        if (!artwork.isEmpty()) {
            network.apiUrl(artwork);
        }
        return new NativeTrack(
            id, title, json.optString("artist"), artwork, streamPath, source.equals("local"), json.optString("provider"),
            json.optString("mediaRevision"), json.optLong("sizeBytes", -1),
            json.optLong("durationMs", 0), json.optString("format"),
            json.isNull("lossless") ? null : json.optBoolean("lossless")
        );
    }

    static NativeTrack fromItem(MediaItem item, NativeNetwork network) {
        Bundle extras = item.mediaMetadata.extras;
        try {
            return extras == null ? null : read(new JSONObject(extras.getString("track", "{}")), network);
        } catch (JSONException | IllegalArgumentException ignored) {
            return null;
        }
    }

    static NativeTrack fromCatalog(JSONObject json, String id, String path, NativeNetwork network) throws JSONException {
        if (!id.equals(json.getString("id")) || !json.optBoolean("nas")) {
            throw new IllegalArgumentException("曲目未收录至 NAS");
        }
        String revision = json.getString("mediaRevision");
        String artwork = json.optString("artUrl");
        return read(new JSONObject().put("id", id).put("title", json.getString("title"))
            .put("artist", json.optString("artist")).put("source", "local")
            .put("streamPath", path + "/audio?revision=" + Uri.encode(revision))
            .put("artworkPath", artwork).put("mediaRevision", revision)
            .put("sizeBytes", json.getLong("size")).put("durationMs", json.optLong("durationMs"))
            .put("format", json.optString("format")).put("lossless", json.opt("lossless")), network);
    }

    static boolean isOfflineOnly(MediaItem item) {
        return item != null && item.mediaMetadata.extras != null && item.mediaMetadata.extras.getBoolean("offlineOnly");
    }

    String cacheKey() {
        return id + ":" + mediaRevision;
    }

    boolean cacheable() {
        return local && !mediaRevision.trim().isEmpty() && sizeBytes > 0 && sizeBytes <= OfflineCache.MAX_LIMIT_BYTES;
    }

    JSONObject toJson() throws JSONException {
        return new JSONObject()
            .put("id", id).put("title", title).put("artist", artist)
            .put("artworkPath", artworkPath).put("streamPath", streamPath)
            .put("provider", provider).put("source", local ? "local" : "online").put("mediaRevision", mediaRevision)
            .put("sizeBytes", sizeBytes).put("durationMs", durationMs).put("format", format).put("lossless", lossless);
    }

    MediaItem toItem(NativeNetwork network, boolean offlineOnly) throws JSONException {
        Bundle extras = new Bundle();
        extras.putString("track", toJson().toString());
        extras.putBoolean("offlineOnly", offlineOnly);
        Uri uri = Uri.parse(network.apiUrl(streamPath).toString());
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
            .setTitle(title)
            .setArtist(artist)
            .setExtras(extras);
        if (!artworkPath.isEmpty() && !offlineOnly) {
            metadata.setArtworkUri(Uri.parse(network.apiUrl(artworkPath).toString()));
        }
        MediaItem.Builder item = new MediaItem.Builder()
            .setMediaId(id)
            .setUri(uri)
            .setRequestMetadata(new MediaItem.RequestMetadata.Builder().setMediaUri(uri).build())
            .setMediaMetadata(metadata.build());
        if (cacheable()) {
            item.setCustomCacheKey(cacheKey());
        }
        return item.build();
    }
}
