import { devvit } from '@devvit/start/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    devvit({
      client: {
        build: {
          sourcemap: false,
          chunkSizeWarningLimit: 3000,
          rollupOptions: {
            output: {
              manualChunks(id) {
                return id.includes('node_modules/phaser/')
                  ? 'phaser'
                  : undefined;
              },
            },
          },
        },
      },
    }),
  ],
});
