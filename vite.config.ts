import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  server: { port: 5173, strictPort: false },
  worker: { format: 'es' },
  optimizeDeps: { exclude: ['opencascade.js'] },
  build: { target: 'es2020', outDir: 'dist' },
})
