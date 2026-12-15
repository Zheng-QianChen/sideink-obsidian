import * as esbuild from 'esbuild';
import fs from 'node:fs';

const stripNodePrefixPlugin = {
  name: 'strip-node-prefix',
  setup(build) {
    build.onResolve({ filter: /^node:/ }, (args) => ({
      path: args.path.slice(5),
      external: true,
    }));
  },
};

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: 'main.js',
  external: [
    'obsidian',
    'electron',
    '@codemirror/autocomplete',
    '@codemirror/collab',
    '@codemirror/commands',
    '@codemirror/language',
    '@codemirror/lint',
    '@codemirror/search',
    '@codemirror/state',
    '@codemirror/view',
    '@lezer/common',
    '@lezer/highlight',
    '@lezer/lr',
    'fs',
    'path',
    'os',
    'crypto',
    'zlib',
    'util',
  ],
  minify: true,
  legalComments: 'none',
  sourcemap: false,
  plugins: [stripNodePrefixPlugin],
  logLevel: 'info',
});

const kb = (fs.statSync('main.js').size / 1024).toFixed(1);
console.log(`[sideink-obsidian] Built main.js (${kb} KiB)`);
