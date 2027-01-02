package com.watchparty.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.net.Uri;
import android.content.DialogInterface;
import android.content.Intent;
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
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.TextView;
import android.widget.Toast;

import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;

import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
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
    private TextView chatBtn;
    private TextView decBtn;
    private TextView prevBtn;
    private TextView nextBtn;
    private TextView epBtn;
    private long lastBackAt = 0;
    private ValueCallback<Uri[]> filePathCallback = null;
    private static final int REQ_FILE = 4101;
    private boolean keepHidden = false;
    private ExoPlayer player;

    // 画面比例设置（模仿影视仓）：0=适应 1=裁剪 2=铺满
    private int resizeMode = 0;
    private String lastNativeUrl = "";
    private String lastNativeTitle = "";
    private volatile String lastError = "";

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
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (filePathCallback != null) { try { filePathCallback.onReceiveValue(null); } catch (Throwable t) { } }
                filePathCallback = cb;
                try {
                    // 不用 params.createIntent()：.py/.json 的 MIME 在安卓上认不出，直接用 */*
                    Intent it = new Intent(Intent.ACTION_GET_CONTENT);
                    it.addCategory(Intent.CATEGORY_OPENABLE);
                    it.setType("*/*");
                    startActivityForResult(Intent.createChooser(it, "选择 py / json 文件"), REQ_FILE);
                    return true;
                } catch (Throwable t) {
                    filePathCallback = null;
                    return false;
                }
            }
        });
        web.setWebViewClient(new WebViewClient());
        web.setBackgroundColor(0xFF0A0C12);
        web.addJavascriptInterface(new Bridge(), "AndroidNative");
        web.addJavascriptInterface(new PySrcBridge(), "PySrc");
        // 启动 APK 内置的 Python 运行时（py 爬虫在手机上跑，和影视仓同环境）
        try {
            if (!Python.isStarted()) Python.start(new AndroidPlatform(this));
            // 告诉 pysrc 用户 py 源的存放目录（filesDir）
            Python.getInstance().getModule("pysrc").callAttr("set_dir", getFilesDir().getAbsolutePath());
        } catch (Throwable t) { /* 启动失败就只用服务器源 */ }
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

        // 「聊天」按钮：点了收起原生播放器，回到网页（聊天/弹幕/片库都在网页里）
        chatBtn = new TextView(this);
        chatBtn.setText("💬 聊天");
        chatBtn.setTextSize(13f);
        chatBtn.setTextColor(0xFFFFFFFF);
        chatBtn.setBackgroundColor(0xB3000000);
        chatBtn.setPadding(34, 18, 34, 18);
        chatBtn.setVisibility(View.GONE);
        FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        clp.gravity = Gravity.TOP | Gravity.START;
        clp.setMargins(24, 90, 0, 0);
        chatBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { hidePlayerOverlay(); }
        });
        root.addView(chatBtn, clp);

        // 「⚙ 解码」按钮：自动 → 硬解 → 软解 循环切换（模仿影视仓的解码设置）
        try {
            resizeMode = getPreferences(MODE_PRIVATE).getInt("resizeMode", 0);
        } catch (Throwable t) { resizeMode = 0; }
        try { keepHidden = getPreferences(MODE_PRIVATE).getBoolean("keepHidden", false); } catch (Throwable t) { keepHidden = false; }
        decBtn = new TextView(this);
        decBtn.setTextSize(13f);
        decBtn.setTextColor(0xFFFFFFFF);
        decBtn.setBackgroundColor(0xB3000000);
        decBtn.setPadding(34, 18, 34, 18);
        decBtn.setVisibility(View.GONE);
        FrameLayout.LayoutParams dlp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        dlp.gravity = Gravity.TOP | Gravity.END;
        dlp.setMargins(0, 190, 24, 0);
        decBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { cycleResize(); }
        });
        root.addView(decBtn, dlp);
        updateResizeText();
        applyResize();

        // 「⏮ 上集 / ⏭ 下集」按钮（剧集切换）
        prevBtn = makeOverlayBtn("⏮ 上集", 290);
        prevBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { evalJs("window.__epStep && window.__epStep(-1)"); }
        });
        root.addView(prevBtn, topRightParams(290));
        nextBtn = makeOverlayBtn("⏭ 下集", 390);
        nextBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { evalJs("window.__epStep && window.__epStep(1)"); }
        });
        root.addView(nextBtn, topRightParams(390));

        // 「☰ 选集」：网页里把当前剧集的集数列表传过来 → 原生弹窗选
        epBtn = makeOverlayBtn("☰ 选集", 490);
        epBtn.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { evalJs("window.__openEpisodes && window.__openEpisodes()"); }
        });
        root.addView(epBtn, topRightParams(490));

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

    /** 右上角的浮层按钮（半透明黑底白字） */
    private TextView makeOverlayBtn(String text, int topMargin) {
        TextView t = new TextView(this);
        t.setText(text);
        t.setTextSize(13f);
        t.setTextColor(0xFFFFFFFF);
        t.setBackgroundColor(0xB3000000);
        t.setPadding(34, 18, 34, 18);
        t.setVisibility(View.GONE);
        return t;
    }

    private FrameLayout.LayoutParams topRightParams(int topMargin) {
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        lp.gravity = Gravity.TOP | Gravity.END;
        lp.setMargins(0, topMargin, 24, 0);
        return lp;
    }

    private void evalJs(final String js) {
        try { if (web != null) web.evaluateJavascript(js, null); } catch (Throwable t) { }
    }

    /** 收起原生播放器，回到网页（播放继续，声音不断）——并自动转回竖屏 */
    private void hidePlayerOverlay() {
        keepHidden = true;
        try { getPreferences(MODE_PRIVATE).edit().putBoolean("keepHidden", true).apply(); } catch (Throwable t) { }
        if (playerView != null) playerView.setVisibility(View.GONE);
        if (rotBtn != null) rotBtn.setVisibility(View.GONE);
        if (chatBtn != null) chatBtn.setVisibility(View.GONE);
        if (decBtn != null) decBtn.setVisibility(View.GONE);
        if (prevBtn != null) prevBtn.setVisibility(View.GONE);
        if (nextBtn != null) nextBtn.setVisibility(View.GONE);
        if (epBtn != null) epBtn.setVisibility(View.GONE);
        try {
            if (getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE) {
                setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            }
        } catch (Throwable t) { }
        if (rotBtn != null) rotBtn.setText("⤢ 横屏");
    }

    private void showOverlayButtons() {
        if (rotBtn != null) rotBtn.setVisibility(View.VISIBLE);
        if (chatBtn != null) chatBtn.setVisibility(View.VISIBLE);
        if (decBtn != null) decBtn.setVisibility(View.VISIBLE);
        if (prevBtn != null) prevBtn.setVisibility(View.VISIBLE);
        if (nextBtn != null) nextBtn.setVisibility(View.VISIBLE);
        if (epBtn != null) epBtn.setVisibility(View.VISIBLE);
    }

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
        lastNativeUrl = url != null ? url : "";
        lastNativeTitle = title != null ? title : "";
        lastError = "";
        buildAndPlay(lastNativeUrl, 0, true, 1f);
        if (keepHidden) {
            // 转屏重建后仍是「收起播放器」状态：只出声，网页可见（点「🎬 看视频」再展开）
            playerView.setVisibility(View.GONE);
        } else {
            playerView.setVisibility(View.VISIBLE);
            showOverlayButtons();
        }
    }

    /** 建 ExoPlayer 并播放（保留位置/速度） */
    private void buildAndPlay(String url, long posMs, boolean playing, float rate) {
        try {
            ExoPlayer.Builder b = new ExoPlayer.Builder(this);
            player = b.build();
            player.addListener(new Player.Listener() {
                @Override public void onPlayerError(PlaybackException e) {
                    lastError = e.getErrorCodeName();
                }
                @Override public void onPlaybackStateChanged(int st) {
                    if (st == Player.STATE_READY) lastError = "";
                }
            });
            playerView.setPlayer(player);
            player.setMediaItem(MediaItem.fromUri(url));
            player.setPlaybackSpeed(rate > 0 ? rate : 1f);
            if (posMs > 0) player.seekTo(posMs);
            player.setPlayWhenReady(playing);
            player.prepare();
        } catch (Throwable e) {
            lastError = "BUILD_FAIL:" + e.getClass().getSimpleName();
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

    /** 画面比例三档：适应 → 裁剪 → 铺满（模仿影视仓的画面比例设置） */
    private void applyResize() {
        try {
            if (playerView == null) return;
            int mode = androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FIT;
            if (resizeMode == 1) mode = androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_ZOOM;
            else if (resizeMode == 2) mode = androidx.media3.ui.AspectRatioFrameLayout.RESIZE_MODE_FILL;
            playerView.setResizeMode(mode);
        } catch (Throwable t) { }
    }

    private void updateResizeText() {
        if (decBtn == null) return;
        String t = resizeMode == 1 ? "▣ 裁剪" : (resizeMode == 2 ? "▣ 铺满" : "▣ 适应");
        decBtn.setText(t);
    }

    private void cycleResize() {
        resizeMode = (resizeMode + 1) % 3;
        try { getPreferences(MODE_PRIVATE).edit().putInt("resizeMode", resizeMode).apply(); } catch (Throwable t) { }
        updateResizeText();
        applyResize();
    }

    /** 网页 JS 调用的桥：window.PySrc.* —— 调 APK 内置的 py 源（junso 盘搜免登 / pomo 4K原盘） */
    private class PySrcBridge {
        @JavascriptInterface public String ping() { return callPy("ping"); }
        @JavascriptInterface public String home(String n) { return callPy("home", n); }
        @JavascriptInterface public String lst(String n, String tid, String pg) { return callPy("lst", n, tid, pg); }
        @JavascriptInterface public String search(String n, String key) { return callPy("search", n, key); }
        @JavascriptInterface public String detail(String n, String vid) { return callPy("detail", n, vid); }
        @JavascriptInterface public String play(String n, String flag, String pid) { return callPy("play", n, flag, pid); }
        /** 异步调 py（不阻塞网页 JS 线程 → 不卡界面）：跑完回调 window.__pyCb(id, 结果文本) */
        @JavascriptInterface
        public void pyAsync(final String id, final String fn, final String argsJson) {
            new Thread(new Runnable() { public void run() {
                String out;
                try {
                    org.json.JSONArray arr = new org.json.JSONArray(argsJson == null ? "[]" : argsJson);
                    String[] a = new String[arr.length()];
                    for (int i = 0; i < a.length; i++) a[i] = arr.getString(i);
                    out = callPy(fn, a);
                } catch (Throwable t) {
                    out = "{\"error\":\"" + String.valueOf(t.getMessage()).replace("\"", "'") + "\"}";
                }
                final String res = out;
                ui.post(new Runnable() { public void run() {
                    try {
                        if (web != null) web.evaluateJavascript("window.__pyCb && window.__pyCb("
                                + org.json.JSONObject.quote(id) + "," + org.json.JSONObject.quote(res) + ")", null);
                    } catch (Throwable t) { }
                } });
            } }).start();
        }

        @JavascriptInterface public String sources() { return callPy("sources"); }
        @JavascriptInterface public String add(String name, String code) { return callPy("add", name, code); }
        @JavascriptInterface public String remove(String name) { return callPy("remove", name); }
        /** 下载文本（导入 json 配置里指向的 .py 源用） */
        @JavascriptInterface public String fetchText(String url) {
            try {
                java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setConnectTimeout(12000); c.setReadTimeout(20000);
                c.setRequestProperty("User-Agent", "Mozilla/5.0");
                int code = c.getResponseCode();
                java.io.InputStream ins = code >= 400 ? c.getErrorStream() : c.getInputStream();
                java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[8192]; int n;
                while ((n = ins.read(buf)) > 0) { bo.write(buf, 0, n); if (bo.size() > 2 * 1024 * 1024) break; }
                ins.close();
                return new String(bo.toByteArray(), "UTF-8");
            } catch (Throwable t) { return "ERR " + t.getMessage(); }
        }
    }

    private String callPy(String fn, String... args) {
        try {
            PyObject m = Python.getInstance().getModule("pysrc");
            PyObject r = m.callAttr(fn, (Object[]) args);
            return r == null ? "{}" : r.toString();
        } catch (Throwable th) {
            String msg = String.valueOf(th.getMessage()).replace("\"", "'").replace("\n", " ");
            return "{\"error\":\"" + msg + "\"}";
        }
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
                if (player == null) return;
                boolean remuxStream = lastNativeUrl != null && !lastNativeUrl.contains("raw=1")
                        && !lastNativeUrl.contains("m3u8");
                if (remuxStream && seconds > 1.5) {
                    // 转封装流不可随机 seek → 带 ss= 从目标位置重新转封装（1-3 秒起播）
                    try {
                        String base = lastNativeUrl.replaceAll("([?&])ss=[^&]*", "$1").replace("?&", "?").replaceAll("[?&]$", "");
                        String u = base + (base.indexOf('?') >= 0 ? "&" : "?") + "ss=" + Math.round(seconds);
                        boolean pw = player.getPlayWhenReady();
                        float rt = player.getPlaybackParameters().speed;
                        releasePlayer();
                        buildAndPlay(u, 0, pw, rt);
                    } catch (Throwable t) { }
                } else {
                    player.seekTo(Math.max(0L, (long) (seconds * 1000)));
                }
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
            ui.post(new Runnable() { public void run() { releasePlayer(); hidePlayerOverlay(); } });
        }

        @JavascriptInterface
        public void hidePlayer() {
            ui.post(new Runnable() { public void run() { hidePlayerOverlay(); } });
        }

        @JavascriptInterface
        public void showPlayer() {
            ui.post(new Runnable() { public void run() {
                keepHidden = false;
                try { getPreferences(MODE_PRIVATE).edit().putBoolean("keepHidden", false).apply(); } catch (Throwable t) { }
                if (player != null) {
                    playerView.setVisibility(View.VISIBLE);
                    showOverlayButtons();
                }
            } });
        }

        @JavascriptInterface
        public void setResize(final int mode) {
            ui.post(new Runnable() { public void run() { resizeMode = Math.max(0, Math.min(2, mode)); updateResizeText(); applyResize(); } });
        }

        @JavascriptInterface
        public int getResize() { return resizeMode; }

        @JavascriptInterface
        public void showEpisodes(final String names) {
            ui.post(new Runnable() { public void run() {
                try {
                    if (names == null || names.isEmpty()) return;
                    final String[] arr = names.split("\n");
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("选集（共 " + arr.length + " 集）")
                            .setItems(arr, new DialogInterface.OnClickListener() {
                                @Override public void onClick(DialogInterface d, int which) {
                                    evalJs("window.__epPick && window.__epPick(" + which + ")");
                                }
                            })
                            .setNegativeButton("取消", null)
                            .show();
                } catch (Throwable t) { }
            } });
        }

        @JavascriptInterface
        public String getState() {
            String err = lastError == null ? "" : lastError.replace("\\", "\\\\").replace("\"", "'");
            return "{\"playing\":" + stPlaying
                    + ",\"ready\":" + stReady
                    + ",\"time\":" + (stTimeMs / 1000.0)
                    + ",\"duration\":" + (stDurMs / 1000.0)
                    + ",\"resize\":" + resizeMode
                    + ",\"error\":\"" + err + "\"}";
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE) {
            if (filePathCallback != null) {
                Uri[] res = null;
                try { res = WebChromeClient.FileChooserParams.parseResult(resultCode, data); } catch (Throwable t) { }
                if (res == null && resultCode == RESULT_OK && data != null && data.getData() != null) {
                    res = new Uri[] { data.getData() };
                }
                filePathCallback.onReceiveValue(res);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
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
    public void onBackPressed() {
        // 1) 播放器开着 → 先收起回网页（不退出）
        if (playerView != null && playerView.getVisibility() == View.VISIBLE) {
            hidePlayerOverlay();
            return;
        }
        // 2) 其余交给网页：关弹窗 / 从房间回首页（网页里 window.__onNativeBack）
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {   // 2 秒内再按一次 → 退出 App
            super.onBackPressed();
            return;
        }
        lastBackAt = now;
        evalJs("window.__onNativeBack && window.__onNativeBack()");
        Toast.makeText(this, "再按一次返回退出", Toast.LENGTH_SHORT).show();
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            onBackPressed();
            return true;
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
