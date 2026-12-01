package com.github.tvbox.osc.api;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.TextUtils;

import androidx.lifecycle.Lifecycle;
import androidx.lifecycle.LifecycleOwner;

import com.github.tvbox.osc.ui.activity.DetailActivity;
import com.github.tvbox.osc.ui.activity.HomeActivity;
import com.github.tvbox.osc.util.AppManager;
import com.github.tvbox.osc.util.HawkConfig;
import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.orhanobut.hawk.Hawk;

import org.greenrobot.eventbus.EventBus;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/** Feedback and recovery belong to the route and page that supplied the failing request. */
public final class ManagedRoute {
    private static final long WINDOW_MS = TimeUnit.MINUTES.toMillis(10);
    private static final long RECOVERY_MS = TimeUnit.SECONDS.toMillis(120);
    private static final long POLL_MS = TimeUnit.SECONDS.toMillis(2);
    private static final int MAX_EVENTS = 12;
    private static final int MAX_RESPONSE_BYTES = 1024 * 1024;
    private static final Map<String, Long> recent = new LinkedHashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static volatile ManagedRoute active;
    private final String configUrl;
    private final String routeId;
    private final HttpUrl failureUrl;
    // Recovery state is accessed on the main thread. HTTP callbacks post their results there.
    private Recovery recovery;

    private ManagedRoute(String configUrl, String routeId, HttpUrl failureUrl) {
        this.configUrl = configUrl;
        this.routeId = routeId;
        this.failureUrl = failureUrl;
    }

    private static class Transport {
        // No source credentials, HTTP redirects or automatic retries on a POST.
        static final OkHttpClient client = new OkHttpClient.Builder()
                .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
                .callTimeout(10, TimeUnit.SECONDS).build();
    }

    static boolean isEndpoint(String url) {
        HttpUrl parsed = HttpUrl.parse(url);
        return parsed != null && parsed.encodedPath().endsWith("/mytv/config.json")
                && parsed.username().isEmpty() && parsed.password().isEmpty();
    }

    static boolean hasMarker(JsonObject json) {
        JsonElement value = json == null ? null : json.get("mytvRouteId");
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
                && !value.getAsString().trim().isEmpty() && value.getAsString().length() <= 128;
    }

    // Called after successfully parsing both a network response and the URL-keyed offline cache.
    static synchronized boolean activate(String url, JsonObject json) {
        if (!url.equals(Hawk.get(HawkConfig.API_URL, ""))) return false;
        ManagedRoute previous = active;
        if (!isEndpoint(url) || !hasMarker(json)) {
            active = null;
            if (previous != null) previous.stopRecovery();
            return previous != null;
        }
        String id = json.get("mytvRouteId").getAsString();
        if (previous != null && previous.configUrl.equals(url) && previous.routeId.equals(id)) return false;
        active = new ManagedRoute(url, id, HttpUrl.parse(url).resolve("failure"));
        if (previous != null) previous.stopRecovery();
        return true;
    }

    public static ManagedRoute current() {
        ManagedRoute route = active;
        return route != null && route.configUrl.equals(Hawk.get(HawkConfig.API_URL, "")) ? route : null;
    }

    public void catalogFailed(String sourceKey) {
        report("catalog", sourceKey, "", "");
    }

    public void playbackFailed(String sourceKey, String vodId, int episode) {
        if (!TextUtils.isEmpty(vodId) && episode >= 0) {
            report("playback", sourceKey, vodId, Integer.toString(episode));
        }
    }

    private void report(String kind, String sourceKey, String id, String episode) {
        if (TextUtils.isEmpty(sourceKey) || this != current()) return;
        String event = hash(kind, sourceKey, id, episode);
        main.post(() -> {
            if (this != current()) return;
            Activity owner = foregroundActivity();
            if (owner == null || ("catalog".equals(kind) && !(owner instanceof HomeActivity))
                    || ("playback".equals(kind) && !(owner instanceof DetailActivity))) return;
            if (recovery != null && recovery.isCurrent()) return;
            if (!reserve(configUrl + "\n" + routeId + "\n" + event)) return;
            if (recovery != null) recovery.stop();
            recovery = new Recovery(owner);
            JsonObject payload = new JsonObject();
            payload.addProperty("route", routeId);
            payload.addProperty("kind", kind);
            payload.addProperty("event", event);
            Request request = new Request.Builder().url(failureUrl)
                    .post(RequestBody.create(MediaType.parse("application/json; charset=utf-8"), payload.toString())).build();
            recovery.send(request);
        });
    }

    public static void cancelRecovery(Activity page) {
        main.post(() -> {
            ManagedRoute route = current();
            if (route != null && route.recovery != null && route.recovery.owner.get() == page) {
                route.recovery.stop();
            }
        });
    }

    private static Activity foregroundActivity() {
        AppManager manager = AppManager.getInstance();
        if (!manager.isActivity()) return null;
        Activity activity = manager.currentActivity();
        if (activity == null || activity.isFinishing()
                || (android.os.Build.VERSION.SDK_INT >= 17 && activity.isDestroyed())) return null;
        if (!(activity instanceof LifecycleOwner) || !((LifecycleOwner) activity).getLifecycle()
                .getCurrentState().isAtLeast(Lifecycle.State.RESUMED)) return null;
        return activity;
    }

    private void stopRecovery() {
        main.post(() -> {
            if (recovery != null) recovery.stop();
        });
    }

    /** The home page consumes this only while the original failure page is still foreground. */
    public static final class RecoveryReady {
        private final ManagedRoute route;
        private final WeakReference<Activity> owner;
        private final String selectedSource;

        private RecoveryReady(ManagedRoute route, Activity owner, String selectedSource) {
            this.route = route;
            this.owner = new WeakReference<>(owner);
            this.selectedSource = selectedSource;
        }

        public boolean isCurrent() {
            return route == current() && owner.get() != null && owner.get() == foregroundActivity()
                    && selectedSource.equals(Hawk.get(HawkConfig.HOME_API, ""));
        }
    }

    private final class Recovery {
        private final WeakReference<Activity> owner;
        private final String selectedSource;
        private final long deadline = SystemClock.elapsedRealtime() + RECOVERY_MS;
        private final Runnable poll = this::poll;
        private final Runnable timeout = this::stop;
        private Call call;
        private boolean stopped;

        Recovery(Activity owner) {
            this.owner = new WeakReference<>(owner);
            selectedSource = Hawk.get(HawkConfig.HOME_API, "");
            main.postDelayed(timeout, RECOVERY_MS);
        }

        boolean isCurrent() {
            return !stopped && ManagedRoute.this == current() && SystemClock.elapsedRealtime() < deadline
                    && owner.get() != null && owner.get() == foregroundActivity()
                    && selectedSource.equals(Hawk.get(HawkConfig.HOME_API, ""));
        }

        void stop() {
            stopped = true;
            main.removeCallbacks(poll);
            main.removeCallbacks(timeout);
            if (call != null) call.cancel();
        }

        void poll() {
            if (!isCurrent()) { stop(); return; }
            HttpUrl url = failureUrl.resolve("recovery").newBuilder().addQueryParameter("route", routeId).build();
            send(new Request.Builder().url(url).get().build());
        }

        void later() {
            if (!isCurrent()) { stop(); return; }
            main.removeCallbacks(poll);
            main.postDelayed(poll, POLL_MS);
        }

        void send(Request request) {
            if (!isCurrent()) { stop(); return; }
            call = Transport.client.newCall(request);
            call.enqueue(new Callback() {
                @Override public void onFailure(Call call, IOException error) {
                    main.post(Recovery.this::later);
                }

                @Override public void onResponse(Call call, Response response) {
                    JsonObject result = null;
                    try (Response ignored = response) {
                        if ((response.code() == 200 || response.code() == 202) && response.body() != null) {
                            result = readResponse(response);
                        }
                    } catch (IOException | RuntimeException ignored) { }
                    final JsonObject parsed = result;
                    main.post(() -> receive(parsed));
                }
            });
        }

        void receive(JsonObject result) {
            if (!isCurrent()) { stop(); return; }
            if (result == null) { later(); return; }
            String status = string(result, "status");
            if ("pending".equals(status)) { later(); return; }
            if ("ready".equals(status) && result.has("config") && result.get("config").isJsonObject()) {
                JsonObject config = result.getAsJsonObject("config");
                if (hasMarker(config) && config.has("sites") && config.get("sites").isJsonArray()
                        && config.getAsJsonArray("sites").size() > 0) {
                    boolean changed = !routeId.equals(config.get("mytvRouteId").getAsString());
                    stop();
                    if (changed) EventBus.getDefault().post(new RecoveryReady(ManagedRoute.this, owner.get(), selectedSource));
                    return;
                }
            }
            // unavailable/disabled and malformed status responses finish this bounded attempt.
            stop();
        }
    }

    private static JsonObject readResponse(Response response) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        InputStream input = response.body().byteStream();
        byte[] chunk = new byte[8192];
        int length;
        while ((length = input.read(chunk, 0, Math.min(chunk.length, MAX_RESPONSE_BYTES + 1 - bytes.size()))) != -1) {
            bytes.write(chunk, 0, length);
            if (bytes.size() > MAX_RESPONSE_BYTES) throw new IOException("Recovery response too large");
        }
        return new Gson().fromJson(new String(bytes.toByteArray(), StandardCharsets.UTF_8), JsonObject.class);
    }

    private static String string(JsonObject obj, String key) {
        JsonElement value = obj.get(key);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString() ? value.getAsString() : "";
    }

    private static synchronized boolean reserve(String key) {
        long now = SystemClock.elapsedRealtime();
        Iterator<Long> times = recent.values().iterator();
        while (times.hasNext()) {
            if (now - times.next() >= WINDOW_MS) times.remove();
            else break;
        }
        if (recent.size() >= MAX_EVENTS || recent.containsKey(key)) return false;
        recent.put(key, now);
        return true;
    }

    private static String hash(String... fields) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (String field : fields) {
                byte[] bytes = field.getBytes(StandardCharsets.UTF_8);
                digest.update(Integer.toString(bytes.length).getBytes(StandardCharsets.US_ASCII));
                digest.update((byte) ':');
                digest.update(bytes);
            }
            return okio.ByteString.of(digest.digest()).hex();
        } catch (NoSuchAlgorithmException impossible) {
            throw new AssertionError(impossible);
        }
    }
}
