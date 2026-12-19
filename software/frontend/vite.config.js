import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const { API_PROXY_TARGET } = loadEnv(mode, process.cwd(), 'API_');
  return {
    plugins: [react()],
    server: {
      host: '0.0.0.0',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: API_PROXY_TARGET || 'http://127.0.0.1:3000',
          changeOrigin: false,
          configure(proxy) {
            // End the downstream stream if the backend socket vanishes mid-response.
            // Otherwise EventSource can remain connected to a silent development proxy.
            proxy.on('proxyRes', (upstream, request, response) => {
              if (request.url === '/api/v1/events') upstream.once('aborted', () => response.end());
            });
          },
        },
      },
    },
  };
});
