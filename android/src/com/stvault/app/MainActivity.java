package com.stvault.app;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/**
 * ST Vault Android Native Host:
 * - Serves bundled ES-module Web UI over virtual HTTPS origin (https://appassets.androidplatform.net)
 * - True Edge-to-Edge fullscreen rendering with transparent system bars and injected --safe-* CSS variables
 * - Persists vault database atomically inside private app storage
 * - Supports Android system file picker (<input type="file">) for images, fonts, archives & backups
 * - Hosts toggleable 127.0.0.1:9527 receiver for 1-click SillyTavern local push (Case A)
 * - Accepts system SEND / share intents for .json / .txt files (Case B)
 */
public class MainActivity extends Activity {

    private static final String VIRTUAL_HOST = "appassets.androidplatform.net";
    private static final String DB_FILENAME = "st_vault_db.json";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_EXPORT_DOCUMENT = 1002;

    private FrameLayout rootContainer;
    private WebView webView;
    private LocalVaultServer localServer;
    private ValueCallback<Uri[]> pendingFileCallback;
    private String pendingExportContent;
    private String pendingIncomingShareJson;
    private int safeTopDp = 0;
    private int safeRightDp = 0;
    private int safeBottomDp = 0;
    private int safeLeftDp = 0;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        configureEdgeToEdgeWindow();

        rootContainer = new FrameLayout(this);
        rootContainer.setBackgroundColor(Color.parseColor("#16181D"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#16181D"));
        rootContainer.addView(webView, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        ));

        // Edge-to-Edge: never pad rootContainer for status/nav bars so reader background fills the physical screen.
        // Forward bar/cutout heights to CSS (--safe-top/--safe-right/--safe-bottom/--safe-left); pad bottom only for IME.
        final float density = getResources().getDisplayMetrics().density > 0
                ? getResources().getDisplayMetrics().density
                : 1f;
        rootContainer.setOnApplyWindowInsetsListener((v, windowInsets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets bars = windowInsets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsets.Type.ime());
                safeTopDp = Math.round(bars.top / density);
                safeRightDp = Math.round(bars.right / density);
                safeLeftDp = Math.round(bars.left / density);
                int imeBottom = Math.max(0, ime.bottom - bars.bottom);
                safeBottomDp = ime.bottom > bars.bottom ? 0 : Math.round(bars.bottom / density);
                v.setPadding(0, 0, 0, imeBottom);
                pushSafeAreaInsetsToWeb();
                return WindowInsets.CONSUMED;
            } else {
                safeTopDp = Math.round(windowInsets.getSystemWindowInsetTop() / density);
                safeRightDp = Math.round(windowInsets.getSystemWindowInsetRight() / density);
                safeBottomDp = Math.round(windowInsets.getSystemWindowInsetBottom() / density);
                safeLeftDp = Math.round(windowInsets.getSystemWindowInsetLeft() / density);
                v.setPadding(0, 0, 0, 0);
                pushSafeAreaInsetsToWeb();
                return windowInsets.consumeSystemWindowInsets();
            }
        });

        setContentView(rootContainer);
        rootContainer.requestApplyInsets();
        applySystemBarAppearance(false);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);

        webView.addJavascriptInterface(new VaultJsBridge(), "AndroidBridge");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri != null && VIRTUAL_HOST.equals(uri.getHost())) {
                    String path = uri.getPath();
                    if (path == null || path.equals("/") || path.isEmpty()) {
                        path = "/web/index.html";
                    }
                    String assetPath = path.startsWith("/") ? path.substring(1) : path;
                    try {
                        InputStream stream = getAssets().open(assetPath);
                        return new WebResourceResponse(guessMimeType(assetPath), "UTF-8", stream);
                    } catch (IOException e) {
                        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null, null);
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                pushSafeAreaInsetsToWeb();
                if (pendingIncomingShareJson != null) {
                    pushJsonToWebApp(pendingIncomingShareJson);
                    pendingIncomingShareJson = null;
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
                if (pendingFileCallback != null) {
                    pendingFileCallback.onReceiveValue(null);
                }
                pendingFileCallback = filePathCallback;
                try {
                    boolean wantsImage = false;
                    boolean wantsFont = false;
                    boolean hasOther = false;
                    if (params != null && params.getAcceptTypes() != null) {
                        for (String rawType : params.getAcceptTypes()) {
                            if (rawType == null) continue;
                            String t = rawType.trim().toLowerCase();
                            if (t.isEmpty()) continue;
                            if (t.startsWith("image/")) {
                                wantsImage = true;
                            } else if (t.startsWith("font/")
                                    || t.endsWith(".ttf")
                                    || t.endsWith(".otf")
                                    || t.endsWith(".woff")
                                    || t.endsWith(".woff2")) {
                                wantsFont = true;
                            } else {
                                hasOther = true;
                            }
                        }
                    }

                    boolean imageOnly = wantsImage && !wantsFont && !hasOther;
                    boolean allowMultiple = params == null
                            || (!imageOnly && !wantsFont)
                            || params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;

                    Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    // Use */* for fonts so Android file managers never grey out .ttf/.otf/.woff/.woff2 files
                    intent.setType(imageOnly ? "image/*" : "*/*");
                    intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple);

                    String title = imageOnly
                            ? "选择背景图片"
                            : (wantsFont ? "选择字体文件" : "选择归档或备份文件");
                    startActivityForResult(Intent.createChooser(intent, title), REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    pendingFileCallback = null;
                    return false;
                }
            }
        });

        captureIncomingShareIntent(getIntent());
        webView.loadUrl("https://" + VIRTUAL_HOST + "/web/index.html");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIncomingShareIntent(intent);
        if (pendingIncomingShareJson != null) {
            pushJsonToWebApp(pendingIncomingShareJson);
            pendingIncomingShareJson = null;
        }
    }

    private void captureIncomingShareIntent(Intent intent) {
        if (intent == null) return;
        if (Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri streamUri = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (streamUri != null) {
                try (InputStream is = getContentResolver().openInputStream(streamUri)) {
                    if (is != null) {
                        pendingIncomingShareJson = readStreamUtf8(is);
                    }
                } catch (Exception ignored) {
                }
            } else {
                String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
                if (sharedText != null && !sharedText.trim().isEmpty()) {
                    pendingIncomingShareJson = sharedText;
                }
            }
        }
    }

    private void pushJsonToWebApp(String rawContent) {
        if (webView == null || rawContent == null) return;
        final String quoted = JSONObject.quote(rawContent);
        runOnUiThread(() -> webView.evaluateJavascript(
                "window.__onNativeStArchivePush && window.__onNativeStArchivePush(" + quoted + ");",
                null
        ));
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            if (pendingFileCallback == null) return;
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    results = new Uri[count];
                    for (int i = 0; i < count; i++) {
                        results[i] = data.getClipData().getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            pendingFileCallback.onReceiveValue(results);
            pendingFileCallback = null;
            return;
        }

        if (requestCode == REQ_EXPORT_DOCUMENT) {
            if (resultCode == Activity.RESULT_OK && data != null && data.getData() != null && pendingExportContent != null) {
                try (OutputStream os = getContentResolver().openOutputStream(data.getData())) {
                    if (os != null) {
                        os.write(pendingExportContent.getBytes(StandardCharsets.UTF_8));
                        os.flush();
                        Toast.makeText(this, "文件已保存", Toast.LENGTH_SHORT).show();
                    }
                } catch (Exception e) {
                    Toast.makeText(this, "保存失败: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
            pendingExportContent = null;
            return;
        }

        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView != null) {
            webView.evaluateJavascript(
                    "(function(){if(document.body.classList.contains('immersive-reading')){document.body.classList.remove('immersive-reading');return 'handled';}var v=document.getElementById('view-library');if(v&&v.classList.contains('active')&&v.getAttribute('data-mobile-detail')==='true'){v.setAttribute('data-mobile-detail','false');return 'handled';}return 'exit';})()",
                    result -> {
                        if (result == null || !result.contains("handled")) {
                            MainActivity.super.onBackPressed();
                        }
                    }
            );
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (localServer != null) {
            localServer.stop();
        }
        super.onDestroy();
    }

    private String guessMimeType(String path) {
        if (path.endsWith(".html")) return "text/html";
        if (path.endsWith(".css")) return "text/css";
        if (path.endsWith(".js")) return "application/javascript";
        if (path.endsWith(".json")) return "application/json";
        if (path.endsWith(".svg")) return "image/svg+xml";
        if (path.endsWith(".png")) return "image/png";
        return "application/octet-stream";
    }

    private static String readStreamUtf8(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) != -1) {
            bos.write(buf, 0, n);
        }
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    public class VaultJsBridge {

        @JavascriptInterface
        public String loadVaultJson() {
            File dbFile = new File(getFilesDir(), DB_FILENAME);
            if (!dbFile.exists()) return "";
            try (FileInputStream fis = new FileInputStream(dbFile)) {
                return readStreamUtf8(fis);
            } catch (IOException e) {
                return "";
            }
        }

        @JavascriptInterface
        public boolean saveVaultJson(String jsonContent) {
            if (jsonContent == null) return false;
            File tmpFile = new File(getFilesDir(), DB_FILENAME + ".tmp");
            File dbFile = new File(getFilesDir(), DB_FILENAME);
            try (FileOutputStream fos = new FileOutputStream(tmpFile)) {
                fos.write(jsonContent.getBytes(StandardCharsets.UTF_8));
                fos.getFD().sync();
            } catch (IOException e) {
                return false;
            }
            return tmpFile.renameTo(dbFile);
        }

        @JavascriptInterface
        public boolean exportTextFile(String filename, String content) {
            pendingExportContent = content;
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType(filename.endsWith(".txt") ? "text/plain" : "application/json");
                    intent.putExtra(Intent.EXTRA_TITLE, filename);
                    startActivityForResult(intent, REQ_EXPORT_DOCUMENT);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "无法唤起保存窗口: " + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            });
            return true;
        }

        @JavascriptInterface
        public boolean startReceiver(int port) {
            if (localServer != null && localServer.isRunning()) {
                return true;
            }
            localServer = new LocalVaultServer(port, MainActivity.this::pushJsonToWebApp);
            return localServer.start();
        }

        @JavascriptInterface
        public void stopReceiver() {
            if (localServer != null) {
                localServer.stop();
            }
        }

        @JavascriptInterface
        public boolean isReceiverRunning() {
            return localServer != null && localServer.isRunning();
        }

        @JavascriptInterface
        public void setSystemBarAppearance(boolean isLightBackground) {
            runOnUiThread(() -> applySystemBarAppearance(isLightBackground));
        }

        @JavascriptInterface
        public void syncSystemBarTheme(boolean isLight) {
            runOnUiThread(() -> applySystemBarAppearance(isLight));
        }
    }

    private void configureEdgeToEdgeWindow() {
        Window window = getWindow();
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);

        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }

        if (Build.VERSION.SDK_INT >= 29) {
            window.setNavigationBarContrastEnforced(false);
            window.setStatusBarContrastEnforced(false);
        }

        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false);
        } else {
            View decor = window.getDecorView();
            int flags = decor.getSystemUiVisibility()
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            decor.setSystemUiVisibility(flags);
        }
    }

    private void pushSafeAreaInsetsToWeb() {
        if (webView == null) return;
        final String js = "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--safe-top','" + safeTopDp + "px');"
                + "r.setProperty('--safe-right','" + safeRightDp + "px');"
                + "r.setProperty('--safe-bottom','" + safeBottomDp + "px');"
                + "r.setProperty('--safe-left','" + safeLeftDp + "px');"
                + "})();";
        runOnUiThread(() -> webView.evaluateJavascript(js, null));
    }

    private void applySystemBarAppearance(boolean isLight) {
        Window window = getWindow();
        int canvasBg = Color.parseColor(isLight ? "#F6F3EC" : "#161B22");
        if (rootContainer != null) {
            rootContainer.setBackgroundColor(canvasBg);
        }
        if (webView != null) {
            webView.setBackgroundColor(canvasBg);
        }
        window.setStatusBarColor(Color.TRANSPARENT);
        window.setNavigationBarColor(Color.TRANSPARENT);

        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = window.getInsetsController();
            if (controller != null) {
                int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(isLight ? mask : 0, mask);
            }
        } else {
            View decor = window.getDecorView();
            int flags = decor.getSystemUiVisibility()
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
            if (isLight) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            } else {
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            }
            decor.setSystemUiVisibility(flags);
        }
    }
}
