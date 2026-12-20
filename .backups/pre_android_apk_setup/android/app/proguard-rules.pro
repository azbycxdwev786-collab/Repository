# Keep JavascriptInterface bridge intact
-keepattributes JavascriptInterface
-keepclassmembers class com.dubox.player.DuboxAndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
