package us.acekor.mymusic;

import android.app.PendingIntent;
import android.content.Intent;
import android.os.Bundle;
import android.os.Process;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSourceBitmapLoader;
import androidx.media3.datasource.okhttp.OkHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.exoplayer.source.ShuffleOrder;
import androidx.media3.session.CacheBitmapLoader;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import androidx.media3.session.SessionCommand;
import androidx.media3.session.SessionResult;
import androidx.core.content.ContextCompat;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.SettableFuture;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import org.json.JSONArray;
import org.json.JSONException;

@UnstableApi
public final class PlaybackService extends MediaSessionService {
    static final SessionCommand LOAD_QUEUE = new SessionCommand("us.acekor.mymusic.LOAD_QUEUE", Bundle.EMPTY);
    static final SessionCommand SET_MODE = new SessionCommand("us.acekor.mymusic.SET_MODE", Bundle.EMPTY);

    static final SessionCommand CLEAR_OFFLINE = new SessionCommand("us.acekor.mymusic.CLEAR_OFFLINE", Bundle.EMPTY);
    static final SessionCommand REMOVE_OFFLINE = new SessionCommand("us.acekor.mymusic.REMOVE_OFFLINE", Bundle.EMPTY);

    private MyMusicApplication app;
    private ExoPlayer player;
    private MediaSession session;
    private ProgressiveMediaSource.Factory streaming;
    private NativeTrack current;
    private boolean begun;
    private final Set<String> removingOffline = new HashSet<>();
    private final Runnable sessionChanged = this::onAuthChanged;

    @Override
    public void onCreate() {
        super.onCreate();
        DefaultMediaNotificationProvider notifications = new DefaultMediaNotificationProvider.Builder(this).build();
        notifications.setSmallIcon(R.drawable.ic_overtone_mono);
        setMediaNotificationProvider(notifications);
        app = (MyMusicApplication) getApplication();
        OkHttpDataSource.Factory media = new OkHttpDataSource.Factory(app.network.client);
        streaming = new ProgressiveMediaSource.Factory(media);
        player = new ExoPlayer.Builder(this)
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .build();
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        session = new MediaSession.Builder(this, player)
            .setSessionActivity(open)
            .setBitmapLoader(new CacheBitmapLoader(new DataSourceBitmapLoader.Builder(this)
                .setDataSourceFactory(media)
                .setMaximumOutputDimension(512)
                .build()))
            .setCallback(new Commands())
            .build();
        player.addListener(new ListeningHistory());
        app.addSessionListener(sessionChanged);
    }

    @Override
    public MediaSession onGetSession(MediaSession.ControllerInfo controller) {
        return controller.getUid() == Process.myUid() || controller.isTrusted() ? session : null;
    }

    @Override
    public void onDestroy() {
        app.removeSessionListener(sessionChanged);
        app.offline.protect(null);
        session.release();
        player.release();
        super.onDestroy();
    }

    private void onAuthChanged() {
        if (!app.hasSession()) {
            player.stop();
            player.clearMediaItems();
        }
    }

    private void loadQueue(Bundle args) throws JSONException {
        JSONArray tracks = new JSONArray(args.getString("items", "[]"));
        int start = args.getInt("startIndex", -1);
        if (start < 0 || start >= tracks.length()) {
            throw new IllegalArgumentException("播放队列为空");
        }
        boolean offlineOnly = args.getBoolean("offlineOnly");
        List<MediaSource> sources = new ArrayList<>(tracks.length());
        ProgressiveMediaSource.Factory local = null;
        for (int i = 0; i < tracks.length(); i++) {
            NativeTrack track = NativeTrack.read(tracks.getJSONObject(i), app.network);
            if (offlineOnly && (removingOffline.contains(track.id()) || !app.offline.isComplete(track))) {
                throw new IllegalArgumentException("歌曲离线缓存不完整");
            }
            if (track.cacheable()) {
                if (local == null) {
                    local = new ProgressiveMediaSource.Factory(app.offline.dataSources(offlineOnly));
                }
                sources.add(local.createMediaSource(track.toItem(app.network, offlineOnly)));
            } else {
                sources.add(streaming.createMediaSource(track.toItem(app.network, false)));
            }
        }
        long positionMs = args.getLong("positionMs", 0);
        String mode = args.getString("mode", "sequential");
        MediaItem currentItem = player.getCurrentMediaItem();
        if (args.getBoolean("preserve") && currentItem != null &&
            currentItem.mediaId.equals(sources.get(start).getMediaItem().mediaId)) {
            int oldIndex = player.getCurrentMediaItemIndex();
            player.removeMediaItems(oldIndex + 1, player.getMediaItemCount());
            player.removeMediaItems(0, oldIndex);
            player.addMediaSources(0, sources.subList(0, start));
            player.addMediaSources(start + 1, sources.subList(start + 1, sources.size()));
            if ("shuffle".equals(mode)) {
                int[] indices = new int[sources.size()];
                for (int position = 0; position < indices.length; position++) indices[position] = position;
                player.setShuffleOrder(new ShuffleOrder.DefaultShuffleOrder(indices, ThreadLocalRandom.current().nextLong()));
            }
            setMode(mode, false);
            return;
        }
        player.setMediaSources(sources, start, positionMs);
        setMode(mode, true);
        player.prepare();
        player.setPlayWhenReady(args.getBoolean("playing", true));
    }

    private ListenableFuture<SessionResult> removeOffline(String id) {
        if (!id.matches("[A-Za-z0-9_-]{1,128}") || !removingOffline.add(id)) {
            return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_ERROR_BAD_VALUE));
        }
        MediaItem item = player.getCurrentMediaItem();
        if (NativeTrack.isOfflineOnly(item) && item.mediaId.equals(id)) {
            player.stop();
            player.clearMediaItems();
            app.offline.protect(null);
        } else {
            for (int i = player.getMediaItemCount() - 1; i >= 0; i--) {
                item = player.getMediaItemAt(i);
                if (NativeTrack.isOfflineOnly(item) && item.mediaId.equals(id)) player.removeMediaItem(i);
            }
        }
        SettableFuture<SessionResult> result = SettableFuture.create();
        app.offline.remove(id, app.network.sessionRevision(), success -> ContextCompat.getMainExecutor(this).execute(() -> {
            removingOffline.remove(id);
            result.set(new SessionResult(success ? SessionResult.RESULT_SUCCESS : SessionResult.RESULT_ERROR_UNKNOWN));
        }));
        return result;
    }

    private void setMode(String mode, boolean replace) {
        boolean shuffle = "shuffle".equals(mode);
        if (shuffle && (replace || !player.getShuffleModeEnabled()) && player.getMediaItemCount() > 0) {
            int currentIndex = player.getCurrentMediaItemIndex();
            List<Integer> order = new ArrayList<>(player.getMediaItemCount());
            for (int i = 0; i < player.getMediaItemCount(); i++) {
                if (i != currentIndex) {
                    order.add(i);
                }
            }
            Collections.shuffle(order);
            order.add(0, currentIndex);
            int[] indices = new int[order.size()];
            for (int i = 0; i < indices.length; i++) {
                indices[i] = order.get(i);
            }
            player.setShuffleOrder(new ShuffleOrder.DefaultShuffleOrder(indices, ThreadLocalRandom.current().nextLong()));
        }
        player.setShuffleModeEnabled(shuffle);
        player.setRepeatMode("repeatOne".equals(mode) ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
    }

    private final class Commands implements MediaSession.Callback {
        @Override
        public MediaSession.ConnectionResult onConnect(MediaSession mediaSession, MediaSession.ControllerInfo controller) {
            if (controller.getUid() != Process.myUid()) {
                if (!controller.isTrusted()) {
                    return MediaSession.ConnectionResult.reject();
                }
                Player.Commands controls = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS.buildUpon()
                    .remove(Player.COMMAND_CHANGE_MEDIA_ITEMS)
                    .remove(Player.COMMAND_SET_MEDIA_ITEM)
                    .remove(Player.COMMAND_SET_SHUFFLE_MODE)
                    .remove(Player.COMMAND_SET_REPEAT_MODE)
                    .build();
                return MediaSession.ConnectionResult.accept(MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS, controls);
            }
            return MediaSession.ConnectionResult.accept(
                MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon().add(LOAD_QUEUE).add(SET_MODE).add(CLEAR_OFFLINE).add(REMOVE_OFFLINE).build(),
                MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS);
        }

        @Override
        public ListenableFuture<SessionResult> onCustomCommand(MediaSession mediaSession,
            MediaSession.ControllerInfo controller, SessionCommand command, Bundle args) {
            if (controller.getUid() != Process.myUid() || !app.hasSession()) {
                return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED));
            }
            try {
                if (command.equals(LOAD_QUEUE)) {
                    loadQueue(args);
                } else if (command.equals(SET_MODE)) {
                    setMode(args.getString("mode", "sequential"), false);
                } else if (command.equals(REMOVE_OFFLINE)) {
                    return removeOffline(args.getString("trackId", ""));
                } else if (command.equals(CLEAR_OFFLINE)) {
                    if (NativeTrack.isOfflineOnly(player.getCurrentMediaItem())) {
                        player.stop();
                        player.clearMediaItems();
                    }
                    app.offline.protect(null);
                    SettableFuture<SessionResult> result = SettableFuture.create();
                    app.offline.clear(success -> result.set(new SessionResult(success
                        ? SessionResult.RESULT_SUCCESS : SessionResult.RESULT_ERROR_UNKNOWN)));
                    return result;
                } else {
                    return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_ERROR_NOT_SUPPORTED));
                }
                return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
            } catch (IllegalArgumentException | JSONException error) {
                return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_ERROR_BAD_VALUE));
            }
        }
    }

    private final class ListeningHistory implements Player.Listener {
        @Override
        public void onMediaItemTransition(MediaItem item, int reason) {
            if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO || reason == Player.MEDIA_ITEM_TRANSITION_REASON_REPEAT) {
                finishTrack();
            }
            current = item == null ? null : NativeTrack.fromItem(item, app.network);
            begun = false;
        }

        @Override
        public void onEvents(Player source, Player.Events events) {
            int state = source.getPlaybackState();
            boolean protect = current != null && NativeTrack.isOfflineOnly(source.getCurrentMediaItem())
                && state != Player.STATE_IDLE && state != Player.STATE_ENDED;
            app.offline.protect(protect ? current.cacheKey() : null);
            if (state == Player.STATE_ENDED) {
                finishTrack();
            } else if (source.isPlaying() && !begun && current != null) {
                begun = true;
                app.history.played(current);
            }
        }

        private void finishTrack() {
            if (begun && current != null) {
                app.offline.trackFinished(current);
                begun = false;
            }
        }
    }
}
