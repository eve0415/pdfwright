import { defineConfig } from 'tsdown';

export default defineConfig({ platform: 'neutral', entry: { index: 'src/index.ts', testing: 'src/testing.ts' } });
