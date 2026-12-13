package us.acekor.mymusic;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.os.SystemClock;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import okhttp3.Cache;
import okhttp3.HttpUrl;
import okhttp3.Interceptor;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.RequestBody;
import okhttp3.MediaType;
import okio.ByteString;
import org.json.JSONException;
import org.json.JSONObject;

final class NativeNetwork {
    static final String LOGIN_PATH = "/api/v1/auth/login";
    static final String LOGOUT_PATH = "/api/v1/auth/logout";
    static final String PASSWORD_PATH = "/api/v1/auth/password";
    static final String RELEASE_MANIFEST_PATH = "/download/version.json";
    static final String APK_PATH = "/download/mymusic.apk";

    private static final String KEY_ALIAS = "mymusic.session.v1";
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final int GCM_IV_LENGTH = 12;

    private final HttpUrl origin = HttpUrl.get(BuildConfig.SERVER_ORIGIN);
    private final HttpUrl lanOrigin = HttpUrl.get(BuildConfig.LAN_ORIGIN);
    private final SharedPreferences preferences;
    private final Object routingLock = new Object();
    private final OkHttpClient probeClient;
    private static final long PROBE_INTERVAL_MS = 15_000;
    private static final String ROUTE_HEADER = "X-MyMusic-Route";

    record Probe(String status, Long latencyMs) {
        boolean available() {
            return "reachable".equals(status);
        }
    }

    record Connection(long revision, boolean lanSelected, boolean connected, Probe lan, Probe wan) {}

    private static final Probe NOT_CHECKED = new Probe("unknown", null);
    private static final Probe FAILED = new Probe("unavailable", null);
    private volatile Connection connection = new Connection(0, true, false, NOT_CHECKED, NOT_CHECKED);
    private volatile long nextProbe;
    private volatile long sessionRevision;
    private String lanToken;
    private String lanRouteKey;
    private long lanFailedUntil;
    private long wanFailedUntil;

    record LoginKey(String value, long revision) {
        static LoginKey create(long revision) {
            byte[] bytes = new byte[32];
            new SecureRandom().nextBytes(bytes);
            return new LoginKey(ByteString.of(bytes).hex(), revision);
        }

        String digest() {
            return ByteString.encodeUtf8(value).sha256().hex();
        }
    }
    private final Runnable onSessionChanged;
    private String token;
    final OkHttpClient client;

    NativeNetwork(Context context, Runnable onSessionChanged) {
        this.onSessionChanged = onSessionChanged;
        preferences = context.getSharedPreferences("native_session", Context.MODE_PRIVATE);
        token = restoreToken(false);
        lanToken = restoreToken(true);
        probeClient = new OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(2300, TimeUnit.MILLISECONDS)
            .connectTimeout(900, TimeUnit.MILLISECONDS)
            .build();
        client = new OkHttpClient.Builder()
            .cache(new Cache(new File(context.getCacheDir(), "http-artwork"), 32L * 1024 * 1024))
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .addInterceptor(chain -> {
                Long requestEpoch = chain.request().tag(Long.class);
                return authenticatedRequest(chain, true, requestEpoch == null ? sessionRevision : requestEpoch);
            })
            .build();
    }

    private Response authenticatedRequest(Interceptor.Chain chain, boolean retry, long epoch) throws IOException {
        Request request = chain.request();
        if (!isAllowedUrl(request.url())) throw new IOException("该地址不属于 MyMusic");
        Connection route = refreshConnection(false);
        if (epoch != sessionRevision) throw new IOException("账号已切换");
        if (!route.connected()) throw new IOException("MyMusic 入口暂时不可用");
        boolean lan = route.lanSelected();
        Request.Builder outgoing = request.newBuilder().removeHeader("Authorization")
            .removeHeader(ROUTE_HEADER).removeHeader("X-MyMusic-Route-Key").header("X-MyMusic-Client", "android");
        if (!lan) outgoing.header(ROUTE_HEADER, "wan");
        LoginKey loginKey = request.tag(LoginKey.class);
        if (loginKey != null && loginKey.revision() != epoch) throw new IOException("账号已切换");
        if (lan) {
            HttpUrl target = lanOrigin.newBuilder().encodedPath(request.url().encodedPath())
                .encodedQuery(request.url().encodedQuery()).build();
            outgoing.url(target);
            if (loginKey != null) outgoing.header("X-MyMusic-Route-Key", loginKey.digest());
        }
        boolean login = LOGIN_PATH.equals(request.url().encodedPath());
        String session = login ? null : tokenForRequest(lan, epoch);
        if (!login && session == null && currentToken() != null) throw new IOException("连接会话暂不可用");
        if (session != null) outgoing.header("Authorization", "Bearer " + session);
        boolean read = "GET".equals(request.method()) || "HEAD".equals(request.method());
        Response response;
        try {
            response = chain.proceed(outgoing.build());
        } catch (IOException failure) {
            if (chain.call().isCanceled() || epoch != sessionRevision) throw failure;
            synchronized (routingLock) {
                long backoff = SystemClock.elapsedRealtime() + 5_000;
                if (lan) lanFailedUntil = backoff;
                else wanFailedUntil = backoff;
                nextProbe = 0;
            }
            if (retry && read && refreshConnection(false).connected()) return authenticatedRequest(chain, false, epoch);
            throw failure;
        }
        if (epoch != sessionRevision) {
            response.close();
            throw new IOException("账号已切换");
        }
        if (response.code() == 401 && session != null && !PASSWORD_PATH.equals(request.url().encodedPath())) {
            clearIfCurrent(session, lan);
            if (currentToken() != null) {
                response.close();
                if (retry && read && refreshConnection(false).connected()) return authenticatedRequest(chain, false, epoch);
                throw new IOException("连接会话暂不可用");
            }
        }
        return response;
    }

    Connection refreshConnection(boolean force) {
        synchronized (routingLock) {
            long now = SystemClock.elapsedRealtime();
            if (!force && now < nextProbe) return connection;
            Probe local = now < lanFailedUntil ? FAILED : probe(lanOrigin, true);
            boolean needsPair = currentToken() != null && (tokenFor(true) == null || tokenFor(false) == null);
            Probe remote = now < wanFailedUntil ? FAILED
                : force || !local.available() || needsPair ? probe(origin, false) : connection.wan();
            if (remote.available()) {
                if (local.available() && tokenFor(true) == null) provisionSession(true);
                else if (tokenFor(false) == null) provisionSession(false);
            }
            boolean signedIn = currentToken() != null;
            boolean useLan = local.available() && (!signedIn || tokenFor(true) != null);
            boolean useWan = remote.available() && (!signedIn || tokenFor(false) != null);
            connection = new Connection(connection.revision() + 1, useLan || !useWan && connection.lanSelected(),
                useLan || useWan, local, remote);
            long next = SystemClock.elapsedRealtime() + PROBE_INTERVAL_MS;
            if (lanFailedUntil > now) next = Math.min(next, lanFailedUntil);
            if (wanFailedUntil > now) next = Math.min(next, wanFailedUntil);
            nextProbe = next;
            return connection;
        }
    }

    private Probe probe(HttpUrl endpoint, boolean requireLan) {
        long started = SystemClock.elapsedRealtime();
        Request request = new Request.Builder().url(endpoint.resolve("/healthz")).build();
        try (Response response = probeClient.newCall(request).execute()) {
            if (!response.isSuccessful() || response.body() == null) return FAILED;
            JSONObject body = new JSONObject(response.body().string());
            if (!"mymusic".equals(body.optString("service")) || requireLan && !body.optBoolean("lan")) return FAILED;
            return new Probe("reachable", SystemClock.elapsedRealtime() - started);
        } catch (IOException | JSONException failure) {
            return FAILED;
        }
    }

    HttpUrl endpoint(boolean lan) {
        return lan ? lanOrigin : origin;
    }

    boolean hasConnection() {
        return connection.connected();
    }

    boolean isLanResponse(Response response) {
        return response.request().url().host().equals(lanOrigin.host())
            && response.request().url().port() == lanOrigin.port()
            && response.request().url().scheme().equals(lanOrigin.scheme());
    }

    private void provisionSession(boolean toLan) {
        long epoch = sessionRevision;
        String source = tokenFor(!toLan);
        String key;
        synchronized (this) {
            key = lanRouteKey;
        }
        if (source == null || tokenFor(toLan) != null || !toLan && key == null) return;
        String body = toLan ? "{}" : "{\"key\":\"" + key + "\"}";
        Request.Builder request = new Request.Builder()
            .url(origin.resolve(toLan ? "/api/v1/auth/lan-session" : "/api/v1/auth/wan-session"))
            .header("X-MyMusic-Client", "android").header(ROUTE_HEADER, "wan")
            .post(RequestBody.create(body, MediaType.get("application/json")));
        if (toLan) request.header("Authorization", "Bearer " + source);
        try (Response response = probeClient.newCall(request.build()).execute()) {
            if (response.isSuccessful() && response.body() != null) {
                String issued = new JSONObject(response.body().string()).optString("token");
                synchronized (this) {
                    if (epoch == sessionRevision && source.equals(tokenFor(!toLan)) && tokenFor(toLan) == null) replaceToken(issued, toLan, null);
                }
            }
        } catch (IOException | GeneralSecurityException | JSONException ignored) {
            // Keep the signed-in account when the alternate entrance cannot issue a token yet.
        }
    }

    HttpUrl apiUrl(String path) {
        HttpUrl url = resolve(path);
        if (!url.encodedPath().startsWith("/api/v1/")) {
            throw new IllegalArgumentException("MyMusic API 地址无效");
        }
        return url;
    }

    HttpUrl resolve(String path) {
        if (path == null || !path.startsWith("/") || path.startsWith("//") || path.indexOf('\\') != -1) {
            throw new IllegalArgumentException("MyMusic 地址无效");
        }
        HttpUrl url = origin.resolve(path);
        if (!isAllowedUrl(url)) {
            throw new IllegalArgumentException("MyMusic 地址无效");
        }
        return url;
    }

    private boolean isAllowedUrl(HttpUrl url) {
        if (url == null || !url.isHttps() || !url.host().equals(origin.host()) ||
            url.port() != origin.port() || !url.username().isEmpty() ||
            !url.password().isEmpty() || url.fragment() != null) {
            return false;
        }
        String path = url.encodedPath();
        return (path.startsWith("/api/v1/") && !path.equals("/api/v1/auth/lan-session")
            && !path.equals("/api/v1/auth/wan-session")) || path.equals(APK_PATH) || path.equals(RELEASE_MANIFEST_PATH);
    }

    synchronized String currentToken() {
        return token != null ? token : lanToken;
    }

    synchronized String currentUserId() {
        return currentToken() == null ? null : preferences.getString("user_id", null);
    }

    long sessionRevision() {
        return sessionRevision;
    }

    synchronized boolean login(String next, boolean lan, String userId, LoginKey key) throws GeneralSecurityException, IOException {
        if (key == null || key.revision() != sessionRevision) throw new IOException("账号已切换");
        if (userId == null || userId.isEmpty()) throw new GeneralSecurityException("登录响应缺少用户");
        boolean changed = !userId.equals(currentUserId());
        SharedPreferences.Editor saved = preferences.edit().clear().putString("user_id", userId);
        writeToken(saved, next, lan, lan ? key.value() : null);
        if (!saved.commit()) throw new IOException("无法保存账号");
        token = lan ? null : next;
        lanToken = lan ? next : null;
        lanRouteKey = lan ? key.value() : null;
        sessionRevision++;
        nextProbe = 0;
        onSessionChanged.run();
        return changed;
    }

    private synchronized String tokenFor(boolean lan) {
        return lan ? lanToken : token;
    }

    private synchronized String tokenForRequest(boolean lan, long epoch) throws IOException {
        if (epoch != sessionRevision) throw new IOException("账号已切换");
        return tokenFor(lan);
    }

    private void writeToken(SharedPreferences.Editor saved, String next, boolean lan, String key)
        throws GeneralSecurityException, IOException {
        if (next == null || next.isEmpty()) throw new GeneralSecurityException("登录响应缺少会话");
        String prefix = lan ? "lan_" : "";
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, secretKey());
        cipher.updateAAD((lan ? lanOrigin : origin).toString().getBytes(StandardCharsets.UTF_8));
        byte[] encrypted = cipher.doFinal((key == null ? next : next + ":" + key).getBytes(StandardCharsets.UTF_8));
        saved.putString(prefix + "iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
            .putString(prefix + "token", Base64.encodeToString(encrypted, Base64.NO_WRAP));
    }

    private synchronized void replaceToken(String next, boolean lan, String key) throws GeneralSecurityException, IOException {
        SharedPreferences.Editor saved = preferences.edit();
        writeToken(saved, next, lan, key);
        if (!saved.commit()) throw new IOException("无法保存本地会话");
        if (lan) { lanToken = next; lanRouteKey = key; }
        else token = next;
        onSessionChanged.run();
    }

    private synchronized void clearIfCurrent(String expected, boolean lan) {
        if (expected == null || !expected.equals(tokenFor(lan))) return;
        String prefix = lan ? "lan_" : "";
        if (lan) { lanToken = null; lanRouteKey = null; }
        else token = null;
        if (currentToken() == null) sessionRevision++;
        nextProbe = 0;
        preferences.edit().remove(prefix + "token").remove(prefix + "iv").commit();
        onSessionChanged.run();
    }

    synchronized void clearSessions(long epoch) {
        if (epoch != sessionRevision) return;
        token = null;
        lanToken = null;
        lanRouteKey = null;
        sessionRevision++;
        preferences.edit().clear().commit();
        nextProbe = 0;
        onSessionChanged.run();
    }

    private String restoreToken(boolean lan) {
        String prefix = lan ? "lan_" : "";
        try {
            String encodedToken = preferences.getString(prefix + "token", null);
            if (encodedToken == null) return null;
            byte[] iv = Base64.decode(preferences.getString(prefix + "iv", ""), Base64.DEFAULT);
            if (iv.length != GCM_IV_LENGTH) return null;
            byte[] encrypted = Base64.decode(encodedToken, Base64.DEFAULT);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, iv));
            cipher.updateAAD((lan ? lanOrigin : origin).toString().getBytes(StandardCharsets.UTF_8));
            String value = new String(cipher.doFinal(encrypted), StandardCharsets.UTF_8);
            int delimiter = lan ? value.indexOf(':') : -1;
            if (delimiter < 0) return value;
            lanRouteKey = value.substring(delimiter + 1);
            return value.substring(0, delimiter);
        } catch (IOException | GeneralSecurityException | IllegalArgumentException ignored) {
            return null;
        }
    }

    private static SecretKey secretKey() throws GeneralSecurityException, IOException {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (store.getKey(KEY_ALIAS, null) instanceof SecretKey) {
            return (SecretKey) store.getKey(KEY_ALIAS, null);
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        generator.init(new KeyGenParameterSpec.Builder(
            KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build());
        return generator.generateKey();
    }
}
