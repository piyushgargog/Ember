import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  base: './', // relative assets: works in the Android app and under /ember/ on GitHub Pages
  plugins: [react(), tailwindcss()],
  build: { target: 'es2022', sourcemap: false },
  test: { environment: 'node' },
} as never)
