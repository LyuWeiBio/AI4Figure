import tailwindcss from '@tailwindcss/postcss';
import vinext from 'vinext';
import { defineConfig } from 'vite';

// macOS Seatbelt blocks FSEvents, so Codex previews need polling for HMR.
const isCodexSeatbeltSandbox = process.env.CODEX_SANDBOX === 'seatbelt';

export default defineConfig(() => {
  return {
    css: { postcss: { plugins: [tailwindcss()] } },
    server: {
      port: 3000,
      watch: isCodexSeatbeltSandbox ? { useFsEvents: false, usePolling: true } : undefined,
    },
    plugins: [
      vinext(),
    ],
  };
});
