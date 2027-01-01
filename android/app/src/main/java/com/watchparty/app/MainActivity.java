package com.watchparty.app;

import android.app.Activity;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;

import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.ui.PlayerView;

/**
 * 一起看 Android 壳：WebView 负责房间同步/聊天（网页），
 * 视频用原生 ExoPlayer 播放（能解 MKV / HEVC / TrueHD 等浏览器放不了的片源）。
 * 网页通过 window.AndroidNative.* 这个 JS 桥控制原生播放器。
 */
public class MainActivity extends Activity {

    private static final String START_URL = "https://watchparty-jmwx.onrender.com/";

    private WebView web;
    private PlayerView playerView;
    private TextView rotBtn;
    private ExoPlayer player;

    private final Handler ui = new Handler(Looper.getMainLooper());

    // 给 JS 轮询的状态快照（seconds）
    private volatile boolean stPlaying = false;
    private volatile boolean stReady = false;
    private volatile long stTimeMs = 0;
    private volatile long stDurMs = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        FrameLayout root = new FrameLayout(this);

        web = new WebView(this);
        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        ws.setAllowFileAccess(true);
        ws.setSupportZoom(false);
        ws.setBuiltInZoomControls(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient());
        web.setBackgroundColor(0xFF0A0C12);
        web.addJavascriptInterface(new Bridge(), "AndroidNative");
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));

        playerView = new PlayerView(this);
        playerView.setVisibility(View.GONE);
        playerView.setUseController(true);
        playerView.setKeepScreenOn(true);
        root.addView(playerView, new FrameLayout.LayoutParams(-1, -1));

        // 横屏/竖屏 切换按钮（原生播放器显示时出现）
        rotBtn = new TextView(this);
        rotBtn.setText("⤢ 横屏");
        rotBtn.setTextSize(13f);
        rotBtn.setTextColor(0xFFFFFFFF);
        rotBtn.setBackgroundColor(0xB3000000);
        rotBtn.setPadding(34, 18, 34, 18);
        rotBtn.setVisibility(View.GONE);
        FrameLayout.LayoutParams rlp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        rlp.gravity = Gravity.TOP | Gravity.END;
        rlp.setMargins(0, 90, 24, 0);
        rotBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { toggleOrientation(); }
        });
        root.addView(rotBtn, rlp);

        setContentView(root);
        if (savedInstanceState == null) web.loadUrl(START_URL);

        ui.post(ticker);
    }

    private final Runnable ticker = new Runnable() {
        @Override public void run() {
            if (player != null) {
                try {
                    stPlaying = player.isPlaying();
                    stTimeMs = player.getCurrentPosition();
                    stDurMs = player.getDuration() > 0 ? player.getDuration() : 0;
                    int ps = player.getPlaybackState();
                    stReady = (ps == Player.STATE_READY || ps == Player.STATE_BUFFERING);
                } catch (Exception ignored) { }
            }
            ui.postDelayed(this, 300);
        }
    };

    /** 横屏/竖屏 切换（有些手机自动旋转是关的，给个按钮强制转） */
    private void toggleOrientation() {
        int cur = getResources().getConfiguration().orientation;
        if (cur == Configuration.ORIENTATION_LANDSCAPE) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            if (rotBtn != null) rotBtn.setText("⤢ 横屏");
        } else {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE);
            if (rotBtn != null) rotBtn.setText("⤢ 竖屏");
        }
    }

    private void startNative(String url, String title) {
        try {
            if (player == null) {
                player = new ExoPlayer.Builder(this).build();
                playerView.setPlayer(player);
            }
            player.setMediaItem(MediaItem.fromUri(url));
            player.setPlayWhenReady(true);
            player.prepare();
            playerView.setVisibility(View.VISIBLE);
            if (rotBtn != null) rotBtn.setVisibility(View.VISIBLE);
        } catch (Exception e) {
            playerView.setVisibility(View.GONE);
        }
    }

    private void releasePlayer() {
        try {
            if (player != null) { player.release(); player = null; }
            playerView.setPlayer(null);
        } catch (Exception ignored) { }
        stPlaying = false; stReady = false;
    }

    /** 网页 JS 调用的桥：window.AndroidNative.play(url, title) 等 */
    private class Bridge {

        @JavascriptInterface
        public void play(final String url, final String title) {
            ui.post(new Runnable() { public void run() { startNative(url, title); } });
        }

        @JavascriptInterface
        public void resume() {
            ui.post(new Runnable() { public void run() { if (player != null) player.play(); } });
        }

        @JavascriptInterface
        public void pause() {
            ui.post(new Runnable() { public void run() { if (player != null) player.pause(); } });
        }

        @JavascriptInterface
        public void seekTo(final double seconds) {
            ui.post(new Runnable() { public void run() {
                if (player != null) player.seekTo(Math.max(0L, (long) (seconds * 1000)));
            } });
        }

        @JavascriptInterface
        public void setRate(final double rate) {
            ui.post(new Runnable() { public void run() {
                if (player != null) player.setPlaybackSpeed((float) rate);
            } });
        }

        @JavascriptInterface
        public void stop() {
            ui.post(new Runnable() { public void run() {
                releasePlayer(); playerView.setVisibility(View.GONE);
                if (rotBtn != null) rotBtn.setVisibility(View.GONE);
            } });
        }

        @JavascriptInterface
        public void hidePlayer() {
            ui.post(new Runnable() { public void run() {
                playerView.setVisibility(View.GONE);
                if (rotBtn != null) rotBtn.setVisibility(View.GONE);
            } });
        }

        @JavascriptInterface
        public void showPlayer() {
            ui.post(new Runnable() { public void run() {
                if (player != null) {
                    playerView.setVisibility(View.VISIBLE);
                    if (rotBtn != null) rotBtn.setVisibility(View.VISIBLE);
                }
            } });
        }

        @JavascriptInterface
        public String getState() {
            return "{\"playing\":" + stPlaying
                    + ",\"ready\":" + stReady
                    + ",\"time\":" + (stTimeMs / 1000.0)
                    + ",\"duration\":" + (stDurMs / 1000.0) + "}";
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (web != null) web.saveState(outState);
    }

    @Override
    protected void onRestoreInstanceState(Bundle savedInstanceState) {
        super.onRestoreInstanceState(savedInstanceState);
        if (web != null) web.restoreState(savedInstanceState);
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            if (playerView != null && playerView.getVisibility() == View.VISIBLE) {
                playerView.setVisibility(View.GONE);   // 先收起播放器回网页（继续放）
                if (rotBtn != null) rotBtn.setVisibility(View.GONE);
                return true;
            }
            if (web != null && web.canGoBack()) {
                web.goBack();
                return true;
            }
        }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onDestroy() {
        releasePlayer();
        if (web != null) { web.destroy(); web = null; }
        ui.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
