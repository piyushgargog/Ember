import { Capacitor } from '@capacitor/core'

/**
 * The public release APK is built with VITE_EMBER_STANDALONE=1. It never signs in to the developer's
 * Google project (Drive, Calendar) and never talks to the developer's relay: everything stays on the phone.
 * People who want sync run their own copy (docs/SELF-HOSTING.md).
 */
export const STANDALONE = import.meta.env.VITE_EMBER_STANDALONE === '1'
export const standaloneApp = () => STANDALONE && Capacitor.isNativePlatform()
export const STANDALONE_MESSAGE = 'This public app keeps everything on this phone. For Drive sync or Calendar, run your own copy of Ember (see docs/SELF-HOSTING.md on GitHub).'
