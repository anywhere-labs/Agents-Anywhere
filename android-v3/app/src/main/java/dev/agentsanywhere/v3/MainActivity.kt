package dev.agentsanywhere.v3

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.ui.Root

class MainActivity : ComponentActivity() {
    private val appInstance: App get() = application as App

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
        )
        appInstance.webPool.attachActivity(this)
        appInstance.webPool.startMain()
        handleIncomingIntent(intent)

        setContent {
            val dark = isSystemInDarkTheme()
            LaunchedEffect(dark) {
                val style = if (dark) SystemBarStyle.dark(Color.TRANSPARENT) else SystemBarStyle.light(Color.TRANSPARENT, Color.TRANSPARENT)
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            }
            Root(appInstance)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    override fun onDestroy() {
        appInstance.webPool.attachActivity(null)
        super.onDestroy()
    }

    private fun handleIncomingIntent(intent: Intent?) {
        intent?.data?.let { uri -> appInstance.state.handleDeepLink(uri) }
        AndroidJPushTokenProvider.parseIntent(intent)?.let { dest ->
            appInstance.state.handlePushDestination(dest)
        }
    }
}
