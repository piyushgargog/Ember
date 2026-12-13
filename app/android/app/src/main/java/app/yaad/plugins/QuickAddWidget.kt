package app.yaad.plugins

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.text.format.DateFormat
import android.text.format.DateUtils
import android.widget.RemoteViews
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import `in`.yaad.app.MainActivity
import `in`.yaad.app.R
import java.util.Date

/**
 * Home-screen widget: shows when the next reminder rings and opens Ember to add or ask.
 * Only the time is stored outside the vault. Titles stay encrypted, as in reminder notifications.
 */
class QuickAddWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) = render(context, manager, ids)

    companion object {
        private const val PREFS = "ember_widget"
        private const val NEXT_AT = "next_at"
        private const val TOKEN = "link_token"
        const val TOKEN_EXTRA = "app.ember.widget_token"

        /** Random per-install secret that marks links as coming from this widget, not another app. */
        @JvmStatic
        fun token(context: Context): String {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            prefs.getString(TOKEN, null)?.let { return it }
            val fresh = java.util.UUID.randomUUID().toString()
            prefs.edit().putString(TOKEN, fresh).apply()
            return fresh
        }

        fun setNext(context: Context, at: Long) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putLong(NEXT_AT, at).apply()
            val manager = AppWidgetManager.getInstance(context)
            render(context, manager, manager.getAppWidgetIds(ComponentName(context, QuickAddWidget::class.java)))
        }

        private fun render(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val at = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(NEXT_AT, 0)
            val label = if (at > System.currentTimeMillis()) "Next reminder " + whenText(context, at) else "Ember: add or ask"
            for (id in ids) {
                val v = RemoteViews(context.packageName, R.layout.widget_quick_add)
                v.setTextViewText(R.id.widget_add, label)
                v.setOnClickPendingIntent(R.id.widget_add, link(context, "ember://add", 1))
                v.setOnClickPendingIntent(R.id.widget_voice, link(context, "ember://voice", 2))
                manager.updateAppWidget(id, v)
            }
        }

        private fun whenText(context: Context, at: Long): String {
            val time = DateFormat.getTimeFormat(context).format(Date(at))
            return when {
                DateUtils.isToday(at) -> "today, $time"
                DateUtils.isToday(at - DateUtils.DAY_IN_MILLIS) -> "tomorrow, $time"
                else -> DateUtils.formatDateTime(context, at, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH) + ", $time"
            }
        }

        private fun link(c: Context, uri: String, code: Int): PendingIntent {
            val i = Intent(Intent.ACTION_VIEW, Uri.parse(uri), c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra(TOKEN_EXTRA, token(c))
            return PendingIntent.getActivity(c, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
    }
}

/** Lets the web layer tell the widget when the next reminder rings (0 = none). */
@CapacitorPlugin(name = "EmberWidget")
class WidgetPlugin : Plugin() {
    @PluginMethod
    fun setNext(call: PluginCall) {
        val at = call.getLong("at") ?: 0L
        QuickAddWidget.setNext(context, if (at > 0) at else 0)
        call.resolve()
    }
}
