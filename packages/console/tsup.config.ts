import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    cli: 'src/cli.ts',
    'project-worker': 'src/runtime/projectWorker.ts'
  },
  format: ['cjs'],
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  clean: false,
  dts: true,
  external: ['@open-wxa/wxa-ci-runner', '@open-wxa/wxa-runner-core', '@open-wxa/wxa-runner-extractor'],
  // 浏览器端依赖由 vite 打进静态资源，服务端只打 Node 代码
  noExternal: []
});