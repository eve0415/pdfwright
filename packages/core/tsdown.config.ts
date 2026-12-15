import { defineConfig } from 'tsdown';

export default defineConfig({ platform: 'neutral', unbundle: true, entry: { index: 'src/index.ts', render: 'src/render.ts', testing: 'src/testing.ts' } });
