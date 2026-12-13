package us.acekor.mymusic;

import android.content.ActivityNotFoundException;
import android.content.ComponentName;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.graphics.Color;
import android.view.Window;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.Timeline;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.session.MediaController;
import androidx.media3.session.SessionCommand;
import androidx.media3.session.SessionResult;
import androidx.media3.session.SessionToken;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.common.util.concurrent.FutureCallback;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import java.io.File;
import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

@UnstableApi
@CapacitorPlugin(name = "MyMusicNative")
public final class MyMusicNativePlugin extends Plugin {
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");
    private static final List<String> METHODS = Arrays.asList("GET", "POST", "PUT", "PATCH", "DELETE");
    private static final List<String> ART_TYPES = Arrays.asList("image/jpeg", "image/png", "image/webp", "image/gif", "image/avif");
    private static final int MAX_ART_BYTES = 6 * 1024 * 1024;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService network = Executors.newFixedThreadPool(4);
    private final AtomicBoolean updatePending = new AtomicBoolean();
    private MyMusicApplication app;
    private Executor onMain;
    private MediaController controller;
    private ListenableFuture<MediaController> connection;
    private boolean paused;
    private boolean destroyed;
    private final Runnable offlineListener = () -> notifyListeners("offlineChanged", new JSObject());
    private final Runnable tick = this::emitPlayback;
    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onEvents(Player player, Player.Events events) {
            emitPlayback(events.contains(Player.EVENT_TIMELINE_CHANGED));
        }
    };

    @Override
    public void load() {
        app = (MyMusicApplication) getContext().getApplicationContext();
        onMain = ContextCompat.getMainExecutor(app);
        app.addOfflineListener(offlineListener);
        onMain.execute(this::connect);
    }

    private void connect() {
        if (connection != null || destroyed) {
            return;
        }
        SessionToken token = new SessionToken(app, new ComponentName(app, PlaybackService.class));
        connection = new MediaController.Builder(app, token)
            .setListener(new MediaController.Listener() {
                @Override
                public void onDisconnected(MediaController disconnected) {
                    if (controller == disconnected) {
                        disconnected.removeListener(playerListener);
                        controller = null;
                        connection = null;
                        emitPlayback();
                    }
                }
            })
            .buildAsync();
        Futures.addCallback(connection, new FutureCallback<MediaController>() {
            @Override
            public void onSuccess(MediaController ready) {
                if (!destroyed && ready != null) {
                    controller = ready;
                    controller.addListener(playerListener);
                    emitPlayback();
                }
            }

            @Override
            public void onFailure(Throwable failure) {
                connection = null;
            }
        }, onMain);
    }

    @Override
    protected void handleOnPause() {
        paused = true;
        main.removeCallbacks(tick);
    }

    @Override
    protected void handleOnResume() {
        paused = false;
        emitPlayback(true);
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        main.removeCallbacks(tick);
        app.removeOfflineListener(offlineListener);
        if (controller != null) {
            controller.removeListener(playerListener);
        }
        if (connection != null) {
            MediaController.releaseFuture(connection);
        }
        network.shutdownNow();
    }

    @PluginMethod
    public void getSessionState(PluginCall call) {
        String userId = app.network.currentUserId();
        call.resolve(new JSObject().put("hasSession", userId != null).put("userId", userId));
    }

    @PluginMethod
    public void getConnectionState(PluginCall call) {
        network.execute(() -> {
            boolean disconnected = !app.network.hasConnection();
            NativeNetwork.Connection state = app.network.refreshConnection(Boolean.TRUE.equals(call.getBoolean("refresh")));
            if (disconnected && state.connected()) app.resumeSync();
            call.resolve(connectionState(state));
        });
    }

    private JSObject connectionState(NativeNetwork.Connection state) {
        String active = state.lanSelected() ? "lan" : "wan";
        return new JSObject().put("active", active).put("revision", state.revision())
            .put("status", state.connected() ? active : "unavailable")
            .put("routes", new JSObject().put("lan", routeInfo(true, state.lan())).put("wan", routeInfo(false, state.wan())));
    }

    private JSObject routeInfo(boolean lan, NativeNetwork.Probe probe) {
        JSObject route = new JSObject().put("url", app.network.endpoint(lan).toString()).put("status", probe.status());
        if (probe.latencyMs() != null) route.put("latencyMs", probe.latencyMs());
        return route;
    }

    void navigateBack() {
        notifyListeners("navigateBack", new JSObject());
    }

    @PluginMethod
    public void request(PluginCall call) {
        network.execute(() -> {
            try {
                String path = call.getString("path", "");
                String method = call.getString("method", "GET").toUpperCase(Locale.ROOT);
                if (!METHODS.contains(method)) {
                    call.reject("请求方法无效");
                    return;
                }
                HttpUrl url = NativeNetwork.RELEASE_MANIFEST_PATH.equals(path)
                    ? app.network.resolve(path) : app.network.apiUrl(path);
                String endpoint = url.encodedPath();
                boolean logout = NativeNetwork.LOGOUT_PATH.equals(endpoint) && "POST".equals(method);
                long epoch = app.network.sessionRevision();
                Request.Builder request = new Request.Builder().url(url).tag(Long.class, epoch)
                    .header("Accept", "application/json").header("X-MyMusic-Client", "android");
                Object data = call.getData().opt("body");
                boolean requiresBody = "POST".equals(method) || "PUT".equals(method) || "PATCH".equals(method);
                RequestBody body = requiresBody || "DELETE".equals(method) && data != null
                    ? RequestBody.create(data == null ? "{}" : data.toString(), JSON) : null;
                request.method(method, body);
                NativeNetwork.LoginKey key = NativeNetwork.LOGIN_PATH.equals(endpoint) && "POST".equals(method)
                    ? NativeNetwork.LoginKey.create(epoch) : null;
                if (key != null) request.tag(NativeNetwork.LoginKey.class, key);
                try (Response response = app.network.client.newCall(request.build()).execute()) {
                    ResponseBody responseBody = response.body();
                    String raw = responseBody == null ? "" : responseBody.string();
                    Object decoded = raw.trim().isEmpty() ? JSONObject.NULL : new JSONTokener(raw).nextValue();
                    if (decoded instanceof JSONObject value) {
                        String newToken = value.optString("token");
                        value.remove("token");
                        if (response.isSuccessful() && NativeNetwork.LOGIN_PATH.equals(endpoint)) {
                            boolean lan = app.network.isLanResponse(response);
                            JSONObject user = value.getJSONObject("user");
                            String userId = user.getString("id");
                            if (app.network.login(newToken, lan, userId, key)) main.post(() -> {
                                MediaController active = controller;
                                if (active != null) { active.stop(); active.clearMediaItems(); }
                            });
                        }
                    }
                    call.resolve(new JSObject().put("status", response.code()).put("data", decoded));
                } finally {
                    if (logout) {
                        app.network.clearSessions(epoch);
                    }
                }
            } catch (IOException failure) {
                call.resolve(new JSObject().put("status", 0).put("data", JSONObject.NULL));
            } catch (JSONException | IllegalArgumentException | GeneralSecurityException failure) {
                call.reject("无法处理 MyMusic 响应");
            }
        });
    }

    @PluginMethod
    public void readAsset(PluginCall call) {
        network.execute(() -> {
            try {
                HttpUrl url = app.network.apiUrl(call.getString("path", ""));
                if (!url.encodedPath().endsWith("/art")) {
                    call.reject("封面地址无效");
                    return;
                }
                Request request = new Request.Builder().url(url).build();
                try (Response response = app.network.client.newCall(request).execute()) {
                    ResponseBody body = response.body();
                    String mime = response.header("Content-Type", "").split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
                    if (!response.isSuccessful() || body == null || !ART_TYPES.contains(mime) ||
                        body.contentLength() > MAX_ART_BYTES || body.source().request(MAX_ART_BYTES + 1L)) {
                        call.reject("暂时无法读取封面");
                        return;
                    }
                    call.resolve(new JSObject().put("mime", mime)
                        .put("base64", Base64.encodeToString(body.bytes(), Base64.NO_WRAP)));
                }
            } catch (IOException | IllegalArgumentException failure) {
                call.reject("暂时无法读取封面");
            }
        });
    }

    @PluginMethod
    public void playQueue(PluginCall call) {
        JSArray items = call.getArray("items");
        if (items == null || items.length() == 0) {
            call.reject("播放队列为空");
            return;
        }
        Bundle arguments = new Bundle();
        arguments.putString("items", items.toString());
        arguments.putInt("startIndex", call.getInt("startIndex", -1));
        arguments.putString("mode", mode(call.getString("mode")));
        arguments.putLong("positionMs", Math.max(0, call.getDouble("positionMs", 0.0).longValue()));
        arguments.putBoolean("offlineOnly", call.getBoolean("offlineOnly", false));
        arguments.putBoolean("preserve", call.getBoolean("preserve", false));
        arguments.putBoolean("playing", call.getBoolean("playing", true));
        withController(call, ready -> command(call, ready, PlaybackService.LOAD_QUEUE, arguments));
    }

    @PluginMethod
    public void control(PluginCall call) {
        withController(call, ready -> {
            String action = call.getString("action", "");
            switch (action) {
                case "play" -> play(ready);
                case "pause" -> ready.pause();
                case "toggle" -> {
                    if (ready.getPlayWhenReady() && ready.getPlaybackState() != Player.STATE_ENDED) {
                        ready.pause();
                    } else {
                        play(ready);
                    }
                }
                case "jump" -> ready.seekToDefaultPosition(call.getDouble("positionMs", 0.0).intValue());
                case "next" -> ready.seekToNextMediaItem();
                case "previous" -> ready.seekToPreviousMediaItem();
                case "seek" -> ready.seekTo(Math.max(0, call.getDouble("positionMs", 0.0).longValue()));
                case "volume" -> ready.setVolume(Math.max(0, Math.min(1, call.getDouble("volume", 1.0).floatValue())));
                case "stop" -> stop(ready);
                case "mode" -> {
                    Bundle args = new Bundle();
                    args.putString("mode", mode(call.getString("mode")));
                    command(call, ready, PlaybackService.SET_MODE, args);
                    return;
                }
                default -> {
                    call.reject("播放操作无效");
                    return;
                }
            }
            call.resolve();
            emitPlayback();
        });
    }

    @PluginMethod
    public void getPlaybackState(PluginCall call) {
        withController(call, ready -> call.resolve(playbackState(true)));
    }

    @PluginMethod
    public void listOffline(PluginCall call) {
        network.execute(() -> {
            try {
                call.resolve(new JSObject(app.offline.snapshot().toString()));
            } catch (JSONException | IllegalStateException failure) {
                call.reject("无法读取离线缓存");
            }
        });
    }

    @PluginMethod
    public void saveOffline(PluginCall call) {
        String id = call.getString("trackId", "");
        if (!id.matches("[A-Za-z0-9_-]{1,128}")) {
            call.reject("歌曲信息无效", "INVALID_TRACK");
            return;
        }
        app.offline.save(id, app.network.sessionRevision(), result -> {
            switch (result) {
                case SAVED -> call.resolve(new JSObject().put("status", "saved"));
                case ALREADY_SAVED -> call.resolve(new JSObject().put("status", "alreadySaved"));
                case AUTH_REQUIRED -> call.reject("请登录后下载到本机", result.name());
                case TRACK_UNAVAILABLE -> call.reject("歌曲暂未收录至 NAS，无法下载到本机", result.name());
                case DISCONNECTED -> call.reject("连接不可用，请联网后重试", result.name());
                case CACHE_LIMIT -> call.reject("离线缓存空间不足，请调整缓存上限后重试", result.name());
                case CANCELLED -> call.reject("下载已中断，请重试", result.name());
                case FAILED -> call.reject("暂时无法下载到本机，请重试", result.name());
            }
        });
    }

    @PluginMethod
    public void clearOffline(PluginCall call) {
        withController(call, ready -> command(call, ready, PlaybackService.CLEAR_OFFLINE, Bundle.EMPTY));
    }

    @PluginMethod
    public void removeOffline(PluginCall call) {
        Bundle args = new Bundle();
        args.putString("trackId", call.getString("trackId", ""));
        withController(call, ready -> command(call, ready, PlaybackService.REMOVE_OFFLINE, args));
    }

    @PluginMethod
    public void setOfflineLimit(PluginCall call) {
        app.offline.setLimit(call.getInt("gigabytes", 0), success -> {
            if (success) call.resolve();
            else call.reject("无法设置离线缓存上限");
        });
    }

    @PluginMethod
    public void getAppVersion(PluginCall call) {
        call.resolve(new JSObject().put("versionCode", BuildConfig.VERSION_CODE).put("versionName", BuildConfig.VERSION_NAME));
    }

    @SuppressWarnings("deprecation")
    @PluginMethod
    public void setAppearance(PluginCall call) {
        Boolean light = call.getBoolean("light");
        if (light == null) {
            call.reject("Invalid theme");
            return;
        }
        getActivity().runOnUiThread(() -> {
            Window window = getActivity().getWindow();
            int background = Color.parseColor(light ? "#F3F2EF" : "#101012");
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
            bars.setAppearanceLightStatusBars(light);
            bars.setAppearanceLightNavigationBars(light);
            window.setStatusBarColor(background);
            window.setNavigationBarColor(background);
            getBridge().getWebView().setBackgroundColor(background);
            call.resolve();
        });
    }

    @PluginMethod
    public void installUpdate(PluginCall call) {
        String path = call.getString("downloadPath", "");
        String digest = call.getString("sha256", "");
        int versionCode = call.getInt("versionCode", -1);
        if (!NativeNetwork.APK_PATH.equals(path) || !digest.matches("[0-9a-fA-F]{64}") ||
            versionCode <= BuildConfig.VERSION_CODE || !app.hasSession()) {
            call.reject("更新信息无效，请重新检查版本");
            return;
        }
        onMain.execute(() -> {
            try {
                if (!ApkUpdate.requireInstallerPermission(getActivity())) {
                    call.reject("请允许 MyMusic 安装更新，然后重新点击更新");
                    return;
                }
            } catch (ActivityNotFoundException failure) {
                call.reject("当前设备无法打开安装权限设置");
                return;
            }
            if (!updatePending.compareAndSet(false, true)) {
                call.reject("更新正在下载");
                return;
            }
            network.execute(() -> {
                try {
                    File installer = ApkUpdate.download(app, digest, versionCode);
                    onMain.execute(() -> {
                        updatePending.set(false);
                        try {
                            if (!app.hasSession() || destroyed) {
                                throw new IllegalStateException();
                            }
                            ApkUpdate.openInstaller(getActivity(), installer);
                            call.resolve();
                        } catch (RuntimeException failure) {
                            installer.delete();
                            call.reject("暂时无法打开安装程序");
                        }
                    });
                } catch (Exception failure) {
                    updatePending.set(false);
                    call.reject("更新下载或签名验证失败，请重新检查版本");
                }
            });
        });
    }

    private void withController(PluginCall call, Consumer<MediaController> operation) {
        onMain.execute(() -> {
            connect();
            if (connection == null) {
                call.reject("无法连接系统播放器");
                return;
            }
            Futures.addCallback(connection, new FutureCallback<MediaController>() {
                @Override
                public void onSuccess(MediaController ready) {
                    try {
                        if (ready == null || !ready.isConnected()) {
                            throw new IllegalStateException();
                        }
                        operation.accept(ready);
                    } catch (RuntimeException failure) {
                        call.reject("无法连接系统播放器");
                    }
                }

                @Override
                public void onFailure(Throwable failure) {
                    call.reject("无法连接系统播放器");
                }
            }, onMain);
        });
    }

    private void command(PluginCall call, MediaController ready, SessionCommand action, Bundle args) {
        String message = action.equals(PlaybackService.CLEAR_OFFLINE) ? "无法清空离线缓存" : "这首歌曲暂时无法播放";
        if (action.equals(PlaybackService.REMOVE_OFFLINE)) message = "无法删除离线歌曲";
        final String errorMessage = message;
        Futures.addCallback(ready.sendCustomCommand(action, args), new FutureCallback<SessionResult>() {
            @Override
            public void onSuccess(SessionResult result) {
                if (result != null && result.resultCode == SessionResult.RESULT_SUCCESS) {
                    call.resolve();
                    emitPlayback();
                } else {
                    call.reject(errorMessage);
                }
            }

            @Override
            public void onFailure(Throwable failure) {
                call.reject(errorMessage);
            }
        }, onMain);
    }

    private void emitPlayback() {
        emitPlayback(false);
    }

    private void emitPlayback(boolean includeQueue) {
        main.removeCallbacks(tick);
        if (paused || destroyed) {
            return;
        }
        notifyListeners("playbackState", playbackState(includeQueue));
        if (controller != null && controller.isPlaying()) {
            main.postDelayed(tick, 500);
        }
    }

    private JSObject playbackState(boolean includeQueue) {
        MediaController player = controller;
        MediaItem item = player == null ? null : player.getCurrentMediaItem();
        boolean hasTrack = item != null;
        JSObject state = new JSObject()
            .put("index", hasTrack ? player.getCurrentMediaItemIndex() : -1)
            .put("playing", hasTrack && player.isPlaying())
            .put("buffering", hasTrack && player.getPlaybackState() == Player.STATE_BUFFERING)
            .put("playWhenReady", hasTrack && player.getPlayWhenReady())
            .put("positionMs", hasTrack ? Math.max(0, player.getCurrentPosition()) : 0)
            .put("durationMs", hasTrack ? Math.max(0, player.getDuration()) : 0)
            .put("mode", player != null && player.getShuffleModeEnabled() ? "shuffle" :
                player != null && player.getRepeatMode() == Player.REPEAT_MODE_ONE ? "repeatOne" : "sequential")
            .put("volume", player == null ? 1 : player.getVolume())
            .put("ended", hasTrack && player.getPlaybackState() == Player.STATE_ENDED);
        if (hasTrack) {
            boolean offlineOnly = NativeTrack.isOfflineOnly(item);
            state.put("offlineOnly", offlineOnly);
            if (offlineOnly && includeQueue) {
                JSArray ids = new JSArray();
                for (int i = 0; i < player.getMediaItemCount(); i++) ids.put(player.getMediaItemAt(i).mediaId);
                state.put("queueIds", ids);
            }
            Timeline timeline = player.getCurrentTimeline();
            if (player.getShuffleModeEnabled() && !timeline.isEmpty()) {
                JSArray order = new JSArray();
                for (int index = timeline.getFirstWindowIndex(true); index >= 0;
                     index = timeline.getNextWindowIndex(index, Player.REPEAT_MODE_OFF, true)) {
                    order.put(index);
                }
                state.put("queueOrder", order);
            }
            state.put("trackId", item.mediaId);
            NativeTrack track = NativeTrack.fromItem(item, app.network);
            if (track != null && !track.local()) state.put("streamPath", track.streamPath());
            if (player.getPlayerError() != null) {
                state.put("error", "这首歌曲暂时无法播放");
            }
        }
        return state;
    }

    private static String mode(String mode) {
        return "shuffle".equals(mode) || "repeatOne".equals(mode) ? mode : "sequential";
    }

    private static void play(MediaController player) {
        if (player.getPlaybackState() == Player.STATE_ENDED) {
            player.seekToDefaultPosition();
        }
        if (player.getPlaybackState() == Player.STATE_IDLE) {
            player.prepare();
        }
        player.play();
    }

    private static void stop(MediaController player) {
        player.stop();
        player.clearMediaItems();
    }
}
