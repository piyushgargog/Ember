package app.yaad.plugins

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.RemoteViews
import `in`.yaad.app.MainActivity
import `in`.yaad.app.R

/** Home-screen widget: "Add" and "Voice" buttons that open Ember straight into the assistant. */
class QuickAddWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        for (id in ids) {
            val v = RemoteViews(context.packageName, R.layout.widget_quick_add)
            v.setOnClickPendingIntent(R.id.widget_add, link(context, "ember://add", 1))
            v.setOnClickPendingIntent(R.id.widget_voice, link(context, "ember://voice", 2))
            manager.updateAppWidget(id, v)
        }
    }
    private fun link(c: Context, uri: String, code: Int): PendingIntent {
        val i = Intent(Intent.ACTION_VIEW, Uri.parse(uri), c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(c, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
}
