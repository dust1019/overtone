package us.acekor.mymusic;

import android.content.Context;
import android.content.SharedPreferences;
import java.io.IOException;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.json.JSONException;
import org.json.JSONObject;

final class HistorySync {
    private static final MediaType JSON = MediaType.get("application/json");
    private final MyMusicApplication app;
    private final SharedPreferences pending;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    HistorySync(MyMusicApplication app) {
        this.app = app;
        pending = app.getSharedPreferences("play_history_pending", Context.MODE_PRIVATE);
    }

    void played(NativeTrack track) {
        String owner = app.network.currentUserId();
        if (owner != null && (track.local() || !track.provider().isEmpty())) {
            long playedAt = System.currentTimeMillis();
            worker.execute(() -> {
                try {
                    JSONObject value = new JSONObject().put("trackId", track.id()).put("playedAt", playedAt);
                    if (!track.local()) value.put("source", track.provider());
                    pending.edit().putString(owner + ":" + UUID.randomUUID(), value.toString()).commit();
                } catch (JSONException ignored) {
                    return;
                }
                flush();
            });
        }
    }

    void resume() {
        if (app.hasSession() && app.isOnline()) {
            worker.execute(this::flush);
        }
    }

    private void flush() {
        String owner = app.network.currentUserId();
        if (owner == null) return;
        for (Map.Entry<String, ?> event : pending.getAll().entrySet()) {
            if (!owner.equals(app.network.currentUserId()) || !app.isOnline()) {
                return;
            }
            String key = event.getKey();
            int split = key.indexOf(':');
            String eventOwner = split < 0 ? "admin" : key.substring(0, split);
            if (!owner.equals(eventOwner)) continue;
            try {
                String stored = (String) event.getValue();
                JSONObject value = stored.startsWith("{") ? new JSONObject(stored) : new JSONObject().put("trackId", stored);
                value.put("id", key.substring(split + 1)).put("ownerId", owner);
                Request request = new Request.Builder().url(app.network.apiUrl("/api/v1/history"))
                    .post(RequestBody.create(value.toString(), JSON)).build();
                try (Response response = app.network.client.newCall(request).execute()) {
                    if (response.isSuccessful() || response.code() == 404 || response.code() == 410) {
                        pending.edit().remove(event.getKey()).apply();
                    } else {
                        return;
                    }
                }
            } catch (IOException | JSONException ignored) {
                return;
            }
        }
    }
}
