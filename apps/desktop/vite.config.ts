import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const defaults = fileURLToPath(new URL('./src/extensionsDefault.ts', import.meta.url));
const extension = process.env.RIVER_PILOT_FRONTEND_EXTENSION;
// Workers and startup read extension metadata without importing React or stylesheets.
const palettes = extension && resolve(dirname(extension), 'palettes.tsx');

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // The classic app and the new one (`src/next`), each its own page on the same host,
  // and an artifact's own window (`artifact.html`).
  build: {
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        next: fileURLToPath(new URL('./next.html', import.meta.url)),
        // An artifact in a window of its own, opened from either app.
        artifact: fileURLToPath(new URL('./artifact.html', import.meta.url)),
      },
    },
  },
  envPrefix: ['VITE_'],
  resolve: {
    // Extensions outside the package share the desktop's React and native APIs.
    dedupe: ['react', 'react-dom', '@tauri-apps/api'],
    alias: {
      '@river-pilot-extensions': extension ? resolve(extension) : defaults,
      '@river-pilot-palettes': palettes && existsSync(palettes) ? palettes : defaults,
      // The browser decoder requires document, which workers do not have.
      'decode-named-character-reference': fileURLToPath(
        import.meta.resolve('decode-named-character-reference'),
      ),
    },
  },
});
