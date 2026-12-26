package sr.surirent.tenant;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.nfc.NfcAdapter;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.util.Log;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONObject;

public class MainActivity extends Activity {
    private static final int CAMERA_REQUEST = 1;
    private static final int FILE_REQUEST = 2;
    private WebView mainView;
    private WebView popupView;
    private FrameLayout container;
    private NfcAdapter nfc;
    private PermissionRequest cameraRequest;
    private ValueCallback<Uri[]> fileRequest;
    private boolean showingError;
    private AppUpdater updater;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WebView.setWebContentsDebuggingEnabled(false);
        container = new FrameLayout(this);
        container.setBackgroundColor(Color.WHITE);
        setContentView(container);
        mainView = createWebView(false);
        container.addView(mainView);
        nfc = NfcAdapter.getDefaultAdapter(this);
        if (state == null || mainView.restoreState(state) == null) {
            mainView.loadUrl(getString(R.string.start_url));
        }
        fullscreen();
    }

    private WebView createWebView(boolean popup) {
        WebView view = new WebView(this);
        view.setLayoutParams(new FrameLayout.LayoutParams(-1, -1));
        view.setOverScrollMode(View.OVER_SCROLL_NEVER);
        WebSettings settings = view.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(!popup);
        settings.setJavaScriptCanOpenWindowsAutomatically(!popup);
        if (Build.VERSION.SDK_INT >= 26) settings.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, true);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView browser, WebResourceRequest request) {
                String url = request.getUrl().toString();
                boolean allowed = popup ? NavigationPolicy.isPopupUrl(url) : NavigationPolicy.isAppUrl(url);
                if (!allowed) notifyUser(getString(R.string.blocked_link));
                return !allowed;
            }

            @Override
            public void onReceivedError(WebView browser, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showLoadError(browser);
            }

            @Override
            public void onReceivedHttpError(WebView browser, WebResourceRequest request, WebResourceResponse response) {
                if (request.isForMainFrame() && response.getStatusCode() >= 400) showLoadError(browser);
            }

            @Override
            public void onReceivedSslError(WebView browser, SslErrorHandler handler, SslError error) {
                handler.cancel();
                notifyUser("De beveiligde verbinding kon niet worden bevestigd. Controleer datum en internetverbinding.");
            }
        });
        view.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onCreateWindow(WebView browser, boolean dialog, boolean userGesture, Message message) {
                if (popup || popupView != null || !NavigationPolicy.isAppUrl(browser.getUrl())) {
                    notifyUser("Er kan nu geen extra betaalvenster worden geopend.");
                    return false;
                }
                popupView = createWebView(true);
                container.addView(popupView);
                WebView.WebViewTransport transport = (WebView.WebViewTransport) message.obj;
                transport.setWebView(popupView);
                message.sendToTarget();
                return true;
            }

            @Override
            public void onCloseWindow(WebView browser) {
                if (browser == popupView) closePopup();
            }

            @Override
            public void onPermissionRequest(PermissionRequest request) {
                if (popup || !NavigationPolicy.isAppUrl(request.getOrigin().toString())
                        || !NavigationPolicy.isAppUrl(view.getUrl())) {
                    request.deny();
                    return;
                }
                boolean video = false;
                for (String resource : request.getResources()) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) video = true;
                }
                if (!video) {
                    request.deny();
                } else if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                } else if (cameraRequest == null) {
                    cameraRequest = request;
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST);
                } else {
                    request.deny();
                }
            }

            @Override
            public void onPermissionRequestCanceled(PermissionRequest request) {
                if (cameraRequest == request) cameraRequest = null;
            }

            @Override
            public boolean onShowFileChooser(WebView browser, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (popup || !NavigationPolicy.isAppUrl(browser.getUrl())) {
                    callback.onReceiveValue(null);
                    notifyUser(getString(R.string.file_chooser_restricted));
                    return true;
                }
                if (fileRequest != null) fileRequest.onReceiveValue(null);
                fileRequest = callback;
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/pdf", "image/*"});
                try {
                    startActivityForResult(intent, FILE_REQUEST);
                } catch (ActivityNotFoundException error) {
                    fileRequest.onReceiveValue(null);
                    fileRequest = null;
                    notifyUser("Er is geen bestandskiezer beschikbaar op dit apparaat.");
                }
                return true;
            }
        });
        return view;
    }

    private void showLoadError(WebView browser) {
        if (showingError || isFinishing() || isDestroyed()) return;
        showingError = true;
        new AlertDialog.Builder(this).setTitle(getString(R.string.unreachable_title))
                .setMessage("Controleer de internetverbinding en probeer opnieuw.")
                .setPositiveButton("Opnieuw proberen", (dialog, which) -> {
                    if (browser == mainView) mainView.loadUrl(getString(R.string.start_url));
                    else if (browser == popupView) popupView.reload();
                })
                .setNegativeButton("Sluiten", (dialog, which) -> {
                    if (browser == popupView) closePopup();
                })
                .setOnDismissListener(dialog -> showingError = false)
                .show();
    }

    private void notifyUser(String message) {
        Log.w(getPackageName(), message);
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    private void closePopup() {
        if (popupView == null) return;
        container.removeView(popupView);
        popupView.stopLoading();
        popupView.destroy();
        popupView = null;
        mainView.requestFocus();
    }

    private void fullscreen() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            container.setOnApplyWindowInsetsListener((view, insets) -> {
                int keyboard = insets.isVisible(WindowInsets.Type.ime())
                        ? insets.getInsets(WindowInsets.Type.ime()).bottom : 0;
                view.setPadding(0, 0, 0, keyboard);
                return insets;
            });
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                controller.hide(WindowInsets.Type.systemBars());
                controller.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE);
        }
    }

    @Override
    public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (focused) fullscreen();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (mainView != null) mainView.onResume();
        if (updater == null) updater = new AppUpdater(this, getString(R.string.update_url));
        updater.checkIfDue();
        if (popupView != null) popupView.onResume();
        if (nfc != null && nfc.isEnabled()) {
            nfc.enableReaderMode(this, tag -> {
                StringBuilder id = new StringBuilder();
                for (byte value : tag.getId()) id.append(String.format(java.util.Locale.ROOT, "%02X", value & 0xff));
                runOnUiThread(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (popupView == null && NavigationPolicy.isAppUrl(mainView.getUrl())) {
                        mainView.evaluateJavascript("window.dispatchEvent(new CustomEvent('apk-nfc-tag',{detail:{id:"
                                + JSONObject.quote(id.toString()) + "}}));", null);
                    }
                });
            }, NfcAdapter.FLAG_READER_NFC_A | NfcAdapter.FLAG_READER_NFC_B
                    | NfcAdapter.FLAG_READER_NFC_F | NfcAdapter.FLAG_READER_NFC_V
                    | NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK, null);
        }
        fullscreen();
    }

    @Override
    protected void onPause() {
        if (nfc != null) nfc.disableReaderMode(this);
        if (mainView != null) mainView.onPause();
        if (popupView != null) popupView.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == CAMERA_REQUEST && cameraRequest != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED
                    && NavigationPolicy.isAppUrl(mainView.getUrl())) {
                cameraRequest.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
            } else {
                cameraRequest.deny();
                notifyUser("Cameratoegang is niet toegestaan.");
            }
            cameraRequest = null;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == FILE_REQUEST && fileRequest != null) {
            fileRequest.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data));
            fileRequest = null;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        mainView.saveState(state);
        super.onSaveInstanceState(state);
    }

    @Override
    public void onBackPressed() {
        if (popupView != null) closePopup();
        else if (mainView.canGoBack()) mainView.goBack();
        else new AlertDialog.Builder(this).setTitle(getString(R.string.exit_title))
                    .setMessage("Gebruik Android-scherm vastzetten als het apparaat in de kiosk moet blijven.")
                    .setPositiveButton("Afsluiten", (dialog, which) -> finish())
                    .setNegativeButton("Annuleren", null).show();
    }

    @Override
    protected void onDestroy() {
        if (cameraRequest != null) cameraRequest.deny();
        if (fileRequest != null) fileRequest.onReceiveValue(null);
        closePopup();
        container.removeView(mainView);
        mainView.destroy();
        super.onDestroy();
    }
}
