package app.yaad.plugins

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.service.quicksettings.TileService
import `in`.yaad.app.MainActivity
import `in`.yaad.app.R

/** Long-press on the app icon: Add, Voice and Search. Voice carries the per-install token, like the widget. */
object EmberShortcuts {
    private fun open(c: Context, uri: String, token: Boolean = false): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(uri), c, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .apply { if (token) putExtra(QuickAddWidget.TOKEN_EXTRA, QuickAddWidget.token(c)) }

    private fun shortcut(c: Context, id: String, label: String, icon: Int, intent: Intent, rank: Int) =
        ShortcutInfo.Builder(c, id).setShortLabel(label).setLongLabel(label).setIcon(Icon.createWithResource(c, icon)).setIntent(intent).setRank(rank).build()

    @JvmStatic
    fun publish(c: Context) {
        val manager = c.getSystemService(ShortcutManager::class.java) ?: return
        runCatching {
            manager.dynamicShortcuts = listOf(
                shortcut(c, "add", "Add or ask", R.drawable.ic_shortcut_add, open(c, "ember://add"), 0),
                shortcut(c, "voice", "Speak", R.drawable.ic_shortcut_mic, open(c, "ember://voice", token = true), 1),
                shortcut(c, "search", "Search", R.drawable.ic_shortcut_search, open(c, "ember://search"), 2),
            )
        }
    }
}

/** Quick Settings tile: "Add to Ember" from the notification shade. */
class AddTileService : TileService() {
    override fun onClick() {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("ember://add"), this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val go = {
            if (Build.VERSION.SDK_INT >= 34) {
                startActivityAndCollapse(PendingIntent.getActivity(this, 7, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        }
        if (isLocked) unlockAndRun(go) else go()
    }
}
