import { build } from 'esbuild';

// The installed application ships one self-contained worker. No runtime esbuild,
// project checkout, browser network, or separate Node installation is needed.
const runtime = await build({
  entryPoints: ['src/export/ograf/runtime.ts'], write: false, bundle: true, minify: true,
  platform: 'browser', format: 'iife', globalName: 'AgentEditingGraphic', legalComments: 'inline',
  define: { 'process.env.NODE_ENV': '"production"' },
});
await build({
  entryPoints: ['server/resolve/ograf-worker.ts'], outfile: 'desktop-dist/ograf-compiler.cjs',
  bundle: true, platform: 'node', target: 'node22', format: 'cjs', minify: true,
  define: { OGRAF_RUNTIME: JSON.stringify(runtime.outputFiles[0].text) },
});
