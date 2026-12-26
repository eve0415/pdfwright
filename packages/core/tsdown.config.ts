import { defineConfig } from 'tsdown';

export default defineConfig({
  platform: 'neutral',
  unbundle: true,
  entry: {
    index: 'src/index.ts',
    codec: 'src/codec.ts',
    inspect: 'src/inspect.ts',
    print: 'src/print.ts',
    render: 'src/render.ts',
    testing: 'src/testing.ts',
  },
});
