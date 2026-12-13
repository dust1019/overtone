package us.acekor.mymusic;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.Set;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

final class ApkUpdate {
    private static final long MAX_APK_BYTES = 128L * 1024 * 1024;

    private ApkUpdate() {}

    static boolean requireInstallerPermission(Activity activity) {
        if (Build.VERSION.SDK_INT < 26 || activity.getPackageManager().canRequestPackageInstalls()) {
            return true;
        }
        activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.fromParts("package", activity.getPackageName(), null)));
        return false;
    }

    static File download(MyMusicApplication app, String digest, int versionCode)
        throws IOException, GeneralSecurityException, PackageManager.NameNotFoundException {
        File folder = new File(app.getCacheDir(), "updates");
        if (!folder.isDirectory() && !folder.mkdirs()) {
            throw new IOException("无法准备更新目录");
        }
        File file = File.createTempFile("mymusic-update-", ".apk", folder);
        boolean verified = false;
        try {
            Request request = new Request.Builder().url(app.network.resolve(NativeNetwork.APK_PATH)).build();
            MessageDigest sha256 = MessageDigest.getInstance("SHA-256");
            try (Response response = app.network.client.newCall(request).execute()) {
                if (response.code() == 401) {
                    throw new IOException("登录已失效，请重新登录");
                }
                ResponseBody body = response.body();
                if (!response.isSuccessful() || body == null || body.contentLength() > MAX_APK_BYTES) {
                    throw new IOException("暂时无法下载更新");
                }
                try (InputStream input = body.byteStream(); FileOutputStream output = new FileOutputStream(file)) {
                    byte[] buffer = new byte[65536];
                    long bytes = 0;
                    for (int count = input.read(buffer); count != -1; count = input.read(buffer)) {
                        bytes += count;
                        if (bytes > MAX_APK_BYTES) {
                            throw new IOException("更新文件超过大小限制");
                        }
                        sha256.update(buffer, 0, count);
                        output.write(buffer, 0, count);
                    }
                }
            }
            if (!hex(sha256.digest()).equals(digest.toLowerCase(Locale.ROOT))) {
                throw new GeneralSecurityException("更新文件校验失败，请重新检查版本");
            }
            verifyPackage(app, file, versionCode);
            verified = true;
            return file;
        } finally {
            if (!verified) {
                file.delete();
            }
        }
    }

    static void openInstaller(Activity activity, File file) {
        Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", file);
        Intent install = new Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        activity.startActivity(install);
        File[] previous = file.getParentFile().listFiles();
        if (previous != null) {
            for (File item : previous) {
                if (!file.equals(item) && item.getName().startsWith("mymusic-update-")) {
                    item.delete();
                }
            }
        }
    }

    @SuppressWarnings("deprecation")
    private static void verifyPackage(Context context, File file, int versionCode)
        throws GeneralSecurityException, PackageManager.NameNotFoundException {
        PackageManager packages = context.getPackageManager();
        int signatureFlag = Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
        PackageInfo installed = packages.getPackageInfo(context.getPackageName(), signatureFlag);
        PackageInfo update = packages.getPackageArchiveInfo(file.getAbsolutePath(), signatureFlag);
        if (update == null || !installed.packageName.equals(update.packageName) ||
            version(update) != versionCode || version(update) <= version(installed) ||
            !signatures(update).equals(signatures(installed))) {
            throw new GeneralSecurityException("更新包名、版本或签名与当前应用不匹配");
        }
    }

    @SuppressWarnings("deprecation")
    private static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    @SuppressWarnings("deprecation")
    private static Set<Signature> signatures(PackageInfo info) throws GeneralSecurityException {
        Signature[] signers = Build.VERSION.SDK_INT >= 28 && info.signingInfo != null
            ? info.signingInfo.getApkContentsSigners() : info.signatures;
        if (signers == null || signers.length == 0) {
            throw new GeneralSecurityException("更新包签名不可用");
        }
        return new java.util.HashSet<>(Arrays.asList(signers));
    }

    private static String hex(byte[] value) {
        StringBuilder result = new StringBuilder(value.length * 2);
        for (byte item : value) {
            int unsigned = item & 0xff;
            result.append(Character.forDigit(unsigned >>> 4, 16));
            result.append(Character.forDigit(unsigned & 15, 16));
        }
        return result.toString();
    }
}
