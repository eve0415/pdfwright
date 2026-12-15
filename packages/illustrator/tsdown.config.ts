import { defineConfig } from 'tsdown';

export default defineConfig({ platform: 'neutral', unbundle: true, entry: { index: 'src/index.ts' } });
