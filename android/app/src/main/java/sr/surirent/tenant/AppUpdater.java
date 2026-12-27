package sr.surirent.tenant;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Controleert op een nieuwere versie en installeert die na bevestiging van de gebruiker. */
final class AppUpdater {
    private static final String ACTION = "sr.surirent.UPDATE_RESULT";
    private static final long CHECK_INTERVAL_MS = 60L * 60L * 1000L;

    private final Activity activity;
    private final String updateUrl;
    private final Handler main = new Handler(Looper.getMainLooper());
    private boolean dialogOpen;
    private boolean installing;
    private long lastCheck;

    AppUpdater(Activity activity, String updateUrl) {
        this.activity = activity;
        this.updateUrl = updateUrl;
    }

    void checkIfDue() {
        long now = System.currentTimeMillis();
        if (dialogOpen || installing || now - lastCheck < CHECK_INTERVAL_MS) return;
        lastCheck = now;
        new Thread(() -> {
            try {
                JSONObject info = new JSONObject(readText(updateUrl));
                long latest = info.getLong("versionCode");
                if (latest > currentVersionCode()) {
                    String name = info.optString("versionName", String.valueOf(latest));
                    String apk = info.getString("apk");
                    main.post(() -> askUser(name, apk));
                }
            } catch (Exception ignored) {
                // Geen internet of nog geen release: volgende keer opnieuw.
            }
        }, "app-update-check").start();
    }

    private long currentVersionCode() throws Exception {
        PackageInfo p = activity.getPackageManager().getPackageInfo(activity.getPackageName(), 0);
        return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
    }

    private void askUser(String name, String apkUrl) {
        if (activity.isFinishing() || dialogOpen) return;
        dialogOpen = true;
        new AlertDialog.Builder(activity)
            .setTitle("Update beschikbaar")
            .setMessage("Versie " + name + " is beschikbaar. Nu bijwerken?")
            .setPositiveButton("Bijwerken", (d, w) -> { dialogOpen = false; install(apkUrl); })
            .setNegativeButton("Later", (d, w) -> dialogOpen = false)
            .setOnCancelListener(d -> dialogOpen = false)
            .show();
    }

    private void install(String apkUrl) {
        installing = true;
        Toast.makeText(activity, "Update wordt gedownload...", Toast.LENGTH_LONG).show();
        new Thread(() -> {
            try {
                PackageInstaller installer = activity.getPackageManager().getPackageInstaller();
                PackageInstaller.SessionParams params =
                    new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                int id = installer.createSession(params);
                try (PackageInstaller.Session session = installer.openSession(id)) {
                    HttpURLConnection c = open(apkUrl);
                    try (InputStream in = c.getInputStream();
                         OutputStream out = session.openWrite("update.apk", 0, -1)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                        session.fsync(out);
                    }
                    registerResultReceiver();
                    int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                    Intent intent = new Intent(ACTION).setPackage(activity.getPackageName());
                    session.commit(PendingIntent.getBroadcast(activity, id, intent, flags).getIntentSender());
                }
            } catch (Exception e) {
                installing = false;
                main.post(() -> Toast.makeText(activity, "Update downloaden mislukt. Probeer het later opnieuw.", Toast.LENGTH_LONG).show());
            }
        }, "app-update-install").start();
    }

    private void registerResultReceiver() {
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
                if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                    Intent confirm = intent.getParcelableExtra(Intent.EXTRA_INTENT);
                    if (confirm != null) {
                        confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        context.startActivity(confirm);
                    }
                    return;
                }
                installing = false;
                try { context.unregisterReceiver(this); } catch (Exception ignored) { }
                if (status != PackageInstaller.STATUS_SUCCESS) {
                    Toast.makeText(context, "Update niet geïnstalleerd.", Toast.LENGTH_LONG).show();
                }
            }
        };
        IntentFilter filter = new IntentFilter(ACTION);
        if (Build.VERSION.SDK_INT >= 33) activity.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED);
        else activity.registerReceiver(receiver, filter);
    }

    private static HttpURLConnection open(String url) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(15000);
        c.setReadTimeout(60000);
        c.setInstanceFollowRedirects(true);
        return c;
    }

    private static String readText(String url) throws Exception {
        HttpURLConnection c = open(url);
        try (InputStream in = c.getInputStream()) {
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toString("UTF-8");
        }
    }
}
