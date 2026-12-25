package sr.surirent.posbridge;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Iterator;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

public class MainActivity extends Activity {
    private static final String ORIGIN_HOST = "appassets.local";
    private static final String KEY_ALIAS = "surirent_posbridge";
    private final ExecutorService pool = Executors.newCachedThreadPool();
    private WebView web;

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serveAsset(request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !ORIGIN_HOST.equals(request.getUrl().getHost());
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this).setMessage(message)
                        .setPositiveButton("OK", (d, w) -> result.confirm())
                        .setNegativeButton("Annuleren", (d, w) -> result.cancel())
                        .setOnCancelListener(d -> result.cancel()).show();
                return true;
            }
        });
        web.addJavascriptInterface(new Native(), "NativeBridge");
        web.loadUrl("https://" + ORIGIN_HOST + "/index.html");
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    // De app blijft op de achtergrond doorlopen (geen WebView.onPause) zodat het pollen niet stopt.
    @Override
    public void onBackPressed() {
        moveTaskToBack(true);
    }

    @Override
    protected void onDestroy() {
        pool.shutdownNow();
        super.onDestroy();
    }

    private WebResourceResponse serveAsset(WebResourceRequest request) {
        if (!ORIGIN_HOST.equals(request.getUrl().getHost())) return notFound();
        String path = request.getUrl().getPath();
        if (path == null || path.length() < 2 || path.contains("..")) return notFound();
        try {
            InputStream in = getAssets().open(path.substring(1));
            String mime = path.endsWith(".html") ? "text/html" : path.endsWith(".js") ? "application/javascript"
                    : path.endsWith(".png") ? "image/png" : "application/octet-stream";
            return new WebResourceResponse(mime, "utf-8", in);
        } catch (Exception e) {
            return notFound();
        }
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", null, null);
    }

    private SecretKey secretKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            gen.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
            return gen.generateKey();
        }
        return ((SecretKey) ks.getKey(KEY_ALIAS, null));
    }

    private String encrypt(String plain) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, secretKey());
        byte[] enc = c.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(c.getIV(), Base64.NO_WRAP) + ":" + Base64.encodeToString(enc, Base64.NO_WRAP);
    }

    private String decrypt(String stored) throws Exception {
        String[] parts = stored.split(":");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, secretKey(), new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP)));
        return new String(c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
    }

    private static boolean isPrivate(InetAddress a) {
        if (a.isLoopbackAddress()) return true;
        byte[] b = a.getAddress();
        if (b.length == 4) {
            int x = b[0] & 0xff, y = b[1] & 0xff;
            return x == 10 || (x == 172 && y >= 16 && y <= 31) || (x == 192 && y == 168);
        }
        return (b[0] & 0xfe) == 0xfc;
    }

    private static boolean isLocalHost(String host) {
        try {
            InetAddress[] all = InetAddress.getAllByName(host);
            if (all.length == 0) return false;
            for (InetAddress a : all) if (!isPrivate(a)) return false;
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private String doHttp(String requestJson) {
        JSONObject out = new JSONObject();
        try {
            JSONObject req = new JSONObject(requestJson);
            URL url = new URL(req.getString("url"));
            String proto = url.getProtocol();
            if (!proto.equals("http") && !proto.equals("https")) return out.put("error", "Ongeldig adres.").toString();
            if (req.optBoolean("localOnly") && !isLocalHost(url.getHost())) {
                return out.put("error", "Adres is geen lokaal netwerkadres; opdracht geweigerd.").toString();
            }
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            int timeout = req.optInt("timeout", 15000);
            conn.setConnectTimeout(Math.min(timeout, 15000));
            conn.setReadTimeout(timeout);
            conn.setInstanceFollowRedirects(false);
            conn.setRequestMethod(req.optString("method", "GET"));
            JSONObject headers = req.optJSONObject("headers");
            if (headers != null) {
                for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                    String k = it.next();
                    conn.setRequestProperty(k, headers.getString(k));
                }
            }
            String body = req.optString("body", "");
            if (!body.isEmpty() && !"GET".equals(conn.getRequestMethod())) {
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(body.getBytes(StandardCharsets.UTF_8));
                }
            }
            int status = conn.getResponseCode();
            InputStream in = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (in != null) {
                byte[] chunk = new byte[8192];
                int n;
                while ((n = in.read(chunk)) > 0 && buf.size() < 4_000_000) buf.write(chunk, 0, n);
                in.close();
            }
            conn.disconnect();
            out.put("status", status).put("body", buf.toString("UTF-8"));
        } catch (Exception e) {
            try { out.put("error", "network"); } catch (Exception ignored) { }
        }
        return out.toString();
    }

    private class Native {
        @JavascriptInterface
        public void http(final int id, final String requestJson) {
            pool.execute(() -> {
                String result = doHttp(requestJson);
                runOnUiThread(() -> web.evaluateJavascript(
                        "window.__nativeHttp(" + id + "," + JSONObject.quote(result) + ")", null));
            });
        }

        @JavascriptInterface
        public String getPref(String key) {
            SharedPreferences p = getSharedPreferences("bridge", MODE_PRIVATE);
            String v = p.getString(key, "");
            if (v.isEmpty() || !key.equals("key")) return v;
            try { return decrypt(v); } catch (Exception e) { return ""; }
        }

        @JavascriptInterface
        public void setPref(String key, String value) {
            String stored = value;
            try { if (key.equals("key") && !value.isEmpty()) stored = encrypt(value); } catch (Exception e) { return; }
            getSharedPreferences("bridge", MODE_PRIVATE).edit().putString(key, stored).apply();
        }

        @JavascriptInterface
        public String deviceName() {
            return (Build.MANUFACTURER + " " + Build.MODEL).trim();
        }

        @JavascriptInterface
        public void setRunning(boolean on) {
            Intent i = new Intent(MainActivity.this, KeepAliveService.class);
            if (on) startForegroundService(i); else stopService(i);
        }
    }
}
