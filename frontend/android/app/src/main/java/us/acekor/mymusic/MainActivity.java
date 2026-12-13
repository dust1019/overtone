package us.acekor.mymusic;

import android.os.Bundle;
import android.webkit.WebSettings;
import androidx.activity.OnBackPressedCallback;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public final class MainActivity extends BridgeActivity {
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        SplashScreen.installSplashScreen(this);
        registerPlugin(MyMusicNativePlugin.class);
        super.onCreate(savedInstanceState);
        if (getBridge() != null) {
            WebSettings settings = getBridge().getWebView().getSettings();
            settings.setSupportZoom(false);
            settings.setBuiltInZoomControls(false);
            settings.setDisplayZoomControls(false);
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (getBridge() != null && getBridge().getPlugin("MyMusicNative") != null
                    && getBridge().getPlugin("MyMusicNative").getInstance() instanceof MyMusicNativePlugin music) {
                    music.navigateBack();
                }
            }
        });
    }
}
