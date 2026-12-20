package com.dubox.player

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity

class LockOverlayActivity : AppCompatActivity() {

    private var targetPackage: String = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        targetPackage = intent.getStringExtra("target_package") ?: ""
        val appName = intent.getStringExtra("app_label") ?: "App"

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#07090E"))
            setPadding(48, 72, 48, 72)
        }

        val titleView = TextView(this).apply {
            text = appName
            setTextColor(Color.WHITE)
            textSize = 22f
            gravity = Gravity.CENTER
        }

        val statusView = TextView(this).apply {
            text = "Pattern"
            setTextColor(Color.parseColor("#94A3B8"))
            textSize = 14f
            gravity = Gravity.CENTER
            setPadding(0, 12, 0, 48)
        }

        lateinit var patternView: PatternView
        patternView = PatternView(this) { code ->
            if (PatternPrefs.verifyPattern(this, code)) {
                AppLockerService.markTemporarilyUnlocked(targetPackage)
                finish()
            } else {
                statusView.setTextColor(Color.parseColor("#EF4444"))
                patternView.flashError()
            }
        }

        val padContainer = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                resources.displayMetrics.widthPixels - 120
            )
            addView(patternView)
        }

        root.addView(titleView)
        root.addView(statusView)
        root.addView(padContainer)
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val home = Intent(Intent.ACTION_MAIN).apply {
                    addCategory(Intent.CATEGORY_HOME)
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK
                }
                startActivity(home)
                finish()
            }
        })
    }
}
