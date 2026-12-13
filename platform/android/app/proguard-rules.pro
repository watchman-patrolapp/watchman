# Release minify (R8). Capacitor's android library also ships these plugin
# rules as consumer ProGuard files; they are repeated here so a release build
# still keeps the bridge if that wiring changes.

# Capacitor v3+ plugins are discovered by annotation.
-keep @com.getcapacitor.annotation.CapacitorPlugin public class * {
    @com.getcapacitor.annotation.PermissionCallback <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.Permission <methods>;
    @com.getcapacitor.PluginMethod public <methods>;
}

-keep public class * extends com.getcapacitor.Plugin { *; }

# Capacitor v2 annotations. Deprecated, still referenced by older plugins.
-keep @com.getcapacitor.NativePlugin public class * {
    @com.getcapacitor.PluginMethod public <methods>;
}

# Cordova plugins copied in by cap sync.
-keep public class * extends org.apache.cordova.** {
    public <methods>;
    public <fields>;
}

# WebView Javascript interface used by the Capacitor bridge.
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface

# Firebase Cloud Messaging is a dependency of @capacitor/push-notifications.
# The Firebase AARs ship their own consumer ProGuard rules for their internals,
# so only the service entry point this app subclasses needs a name keep here.
# WidgetMessagingService (kept below) extends the Capacitor MessagingService,
# which extends FirebaseMessagingService.
-keep class com.google.firebase.messaging.FirebaseMessagingService { *; }
-keep class com.capacitorjs.plugins.pushnotifications.MessagingService { *; }
-dontwarn com.google.firebase.**

# Patrol background location (@capacitor-community/background-geolocation) and the
# in-app permission helper. The service is also named in the manifest.
-keep class com.equimaps.capacitor_background_geolocation.** { *; }
-keep class com.watchman.app.WatchmanPatrolPlugin { *; }
-keep class com.watchman.app.PlayIntegrityPlugin { *; }
-keep class com.google.android.play.core.integrity.** { *; }
-dontwarn com.google.android.play.core.integrity.**
-dontwarn com.google.android.gms.**

-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,Exceptions
# No SourceFile/LineNumberTable keep in release rules: symbolicate crashes
# offline from the R8 mapping file emitted with the release build instead.

# Android Auto (Car App Library): the host instantiates only the manifest
# CarAppService by name; it returns the session, and the session constructs
# the screens directly in code. Keep just those entry points and screens so
# the rest of the car package (models, stores, clients, map) can be shrunk
# and obfuscated.
-keep class com.watchman.app.car.WatchmanCarAppService { *; }
-keep class com.watchman.app.car.WatchmanCarSession { *; }
-keep class com.watchman.app.car.screens.*Screen { *; }

# Home-screen widget entry points are instantiated by name outside this app:
# the AppWidgetManager creates the providers from AndroidManifest.xml,
# WorkManager recreates WidgetRefreshWorker from its stored class name, and
# the SOS screen and push messaging service are manifest components. Keep
# only those classes' names stable under R8 instead of relying on manifest
# rewriting alone; MainActivity's widget-link component check also compares
# against MainActivity's class name at runtime. Internal widget helpers
# (stores, repository, renderers, HoldRingView) are referenced only in code
# and stay obfuscatable.
-keep class com.watchman.app.MainActivity { *; }
-keep class com.watchman.app.widget.PatrolWidgetProvider { *; }
-keep class com.watchman.app.widget.NeighbourhoodWidgetProvider { *; }
-keep class com.watchman.app.widget.SosHoldActivity { *; }
-keep class com.watchman.app.widget.WidgetMessagingService { *; }
-keep class com.watchman.app.widget.WidgetRefreshWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
