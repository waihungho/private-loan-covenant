import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Never the project root: its .env holds the throwaway testnet keys.
  envDir: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [react()],
  // The SDK starts its own web worker, which pre-bundling would break.
  optimizeDeps: { exclude: ['@zama-fhe/sdk', '@fhevm/sdk'] },
  worker: { format: 'es' },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    // The licences of bundled packages ask for their text to travel with the code.
    license: { fileName: 'third-party-licenses.md' },
  },
});
