import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    client: 'src/client.ts',
    packaging: 'src/packaging.ts',
    archive: 'src/archive.ts',
    protocol: 'src/protocol.ts'
  },
  format: ['cjs'],
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  clean: true,
  dts: true
});
