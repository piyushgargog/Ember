import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'app.ember',
  appName: 'Ember',
  webDir: 'dist-android',
  ...(process.env.EMBER_ANDROID_RUST_PREVIEW === '1' ? { server: { appStartPath: '/rust-preview/index.html' } } : {}),
  // Debugging and bridge logging stay on only in debug builds (Capacitor defaults); release builds have neither.
  // EMBER_TEST=1 only for a temporary on-device test build (lets us inspect the WebView). Never ship it.
  android: { allowMixedContent: false, captureInput: true, ...(process.env.EMBER_TEST ? { webContentsDebuggingEnabled: true } : {}) },
  loggingBehavior: 'debug',
  plugins: { LocalNotifications: { smallIcon: 'ic_stat_notify', iconColor: '#ff7a1a' } },
}
export default config
