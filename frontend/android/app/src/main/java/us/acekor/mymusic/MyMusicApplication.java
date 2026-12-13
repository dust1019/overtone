package us.acekor.mymusic;

import android.app.Application;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Handler;
import android.os.Looper;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.Executors;
import java.util.concurrent.Executor;

@androidx.media3.common.util.UnstableApi
public final class MyMusicApplication extends Application {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final CopyOnWriteArrayList<Runnable> sessionListeners = new CopyOnWriteArrayList<>();
    private final CopyOnWriteArrayList<Runnable> offlineListeners = new CopyOnWriteArrayList<>();
    NativeNetwork network;
    OfflineCache offline;
    HistorySync history;
    private ConnectivityManager connectivity;
    private final Executor routing = Executors.newSingleThreadExecutor();

    @Override
    public void onCreate() {
        super.onCreate();
        network = new NativeNetwork(this, this::sessionChanged);
        offline = new OfflineCache(this);
        history = new HistorySync(this);
        connectivity = getSystemService(ConnectivityManager.class);
        connectivity.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network active) {
                routing.execute(() -> { network.refreshConnection(true); resumeSync(); });
            }

            @Override
            public void onLost(Network active) {
                routing.execute(() -> network.refreshConnection(true));
            }
        });
    }

    boolean hasSession() {
        return network.currentToken() != null;
    }

    boolean isOnline() {
        return network.hasConnection();
    }

    void addSessionListener(Runnable listener) {
        sessionListeners.add(listener);
    }

    void removeSessionListener(Runnable listener) {
        sessionListeners.remove(listener);
    }

    void addOfflineListener(Runnable listener) {
        offlineListeners.add(listener);
    }

    void removeOfflineListener(Runnable listener) {
        offlineListeners.remove(listener);
    }

    void offlineChanged() {
        main.post(() -> offlineListeners.forEach(Runnable::run));
    }

    void resumeSync() {
        offline.resumePending();
        history.resume();
    }

    private void sessionChanged() {
        offline.cancelStaleSessionWrites();
        main.post(() -> {
            if (hasSession()) {
                resumeSync();
            } else {
                offline.cancelPendingWrites();
            }
            sessionListeners.forEach(Runnable::run);
        });
    }
}
