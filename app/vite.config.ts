import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig, loadEnv, type Plugin } from 'vite'

function relayPolicy(configured?: string): Plugin {
  return {
    name: 'ember-relay-policy',
    transformIndexHtml(page) {
      if (!configured) return page
      const url = new URL(configured)
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
        throw new Error('VITE_EMBER_PUSH_RELAY must be an HTTPS URL without credentials, query or fragment')
      }
      if (url.origin === 'https://script.google.com') return page
      return page.replace(/connect-src ([^;]+);/, (_, allow: string) => `connect-src ${allow} ${url.origin};`)
    },
  }
}

export default defineConfig(({ mode }) => ({
  base: './', // relative assets: works in the Android app and under /ember/ on GitHub Pages
  plugins: [react(), tailwindcss(), relayPolicy(loadEnv(mode, process.cwd()).VITE_EMBER_PUSH_RELAY)],
  build: { target: 'es2022', sourcemap: false },
  test: { environment: 'node' },
} as never))
