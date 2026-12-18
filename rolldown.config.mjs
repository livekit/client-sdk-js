// @ts-check
import terser from '@rollup/plugin-terser';
import { defineConfig } from 'rolldown';
import packageJson from './package.json' with { type: 'json' };

// Rolldown removes types but does not check them. The `build:types` script runs first: tsc
// (TypeScript 7) checks the types and emits the declarations. `isolatedModules` in tsconfig.json
// is on because Oxc, inside Rolldown, compiles one file at a time.

const umdName = packageJson.name.replace(/(^\w|-\w)/g, (s) => s.replace(/-/, '').toUpperCase());

/**
 * Syntax is lowered by Oxc, no polyfills are added. Keep the browsers in step with
 * `.browserslistrc`. `es2017` also lowers object rest/spread, for consumers with old parsers.
 * @type {import('rolldown').RolldownOptions}
 */
const common = {
  platform: 'browser',
  tsconfig: './tsconfig.json',
  transform: {
    target: [
      'es2017',
      'safari11.1',
      'ios11.3',
      'chrome64',
      'firefox58',
      'edge79',
      'opera52',
      'samsung9.2',
    ],
  },
};

/**
 * machina calls `Object.hasOwn` (Safari 15.4) and `WeakRef` (Safari 14.1) when a state machine is
 * created. Oxc converts syntax only, so this rewrites both calls in the bundled copy. Without
 * `WeakRef` the shim holds a strong reference: `createFsm` has one client, the machine itself, so
 * nothing outlives the machine. Remove this when machina supports these browsers upstream.
 * The core entry leaves machina external, so this does not reach it. `isBrowserSupported` reports
 * that: where machina is bundled, the plugin sets `machinaNeedsNativeApis` in utils.ts to `false`.
 * @type {import('rolldown').Plugin}
 */
const machinaBrowserCompat = {
  name: 'machina-browser-compat',
  async transform(code, id) {
    if (/src[\\/]room[\\/]utils\.ts$/.test(id)) {
      // `isBrowserSupported` requires the native APIs only where machina stays external.
      if ((await this.resolve('machina', id))?.external) {
        return null;
      }
      const flag = 'const machinaNeedsNativeApis = true';
      if (!code.includes(flag)) {
        this.error(`machina-browser-compat: "${flag}" not found in ${id}`);
      }
      return { code: code.replace(flag, flag.replace('true', 'false')), map: null };
    }
    if (!/node_modules[\\/]machina[\\/]/.test(id)) {
      return null;
    }
    const rewritten = code
      .replaceAll('Object.hasOwn(', 'Object.prototype.hasOwnProperty.call(')
      .replaceAll('new WeakRef(', 'new __lkWeakRef(');
    if (rewritten === code || /Object\.hasOwn|\bWeakRef\b/.test(rewritten)) {
      // Fail loudly: a machina upgrade changed what this plugin expects.
      this.error(`machina-browser-compat: unexpected Object.hasOwn/WeakRef usage in ${id}`);
    }
    const shim =
      "const __lkWeakRef = typeof WeakRef !== 'undefined' ? WeakRef : " +
      'class { constructor(target) { this.target = target; } deref() { return this.target; } };';
    // The shim stays on the first line (no newline), so the source map lines still match.
    return { code: shim + rewritten, map: null };
  },
};

/**
 * One self-contained ESM file and one minified UMD file.
 * @param {string} input
 * @param {string} suffix file name part after the package name
 * @param {import('@rollup/plugin-terser').Options} [terserOptions]
 * @returns {import('rolldown').RolldownOptions}
 */
const bundle = (input, suffix, terserOptions) => ({
  ...common,
  input,
  plugins: [machinaBrowserCompat],
  output: [
    { file: `dist/${packageJson.name}${suffix}mjs`, format: 'es', sourcemap: true },
    {
      file: `dist/${packageJson.name}${suffix.replace('esm.', 'umd.')}js`,
      format: 'umd',
      sourcemap: true,
      name: umdName + suffix.replace(/\.(esm\.)?$/, ''),
      // terser minifies; Rolldown's own pass would print its output again with whitespace
      minify: false,
      plugins: [terser(terserOptions)],
    },
  ],
});

/**
 * The main entry is one self-contained bundle (ESM and UMD). The core entry is built per module
 * below. An app must import one entry, not both: they do not share code.
 */
export default defineConfig([
  // mangle.safari10: avoid catch/finally identifier reuse that React Native
  // Hermes mis-resolves after catch return (client-sdk-js#1952).
  bundle('src/index.ts', '.esm.', { mangle: { safari10: true } }),
  bundle('src/e2ee/worker/e2ee.worker.ts', '.e2ee.worker.'),
  bundle('src/frameMetadata/worker/frameMetadata.worker.ts', '.fm.worker.'),
  {
    // The light entry: one file per module and dependencies left external, so a consumer's
    // bundler drops unused modules whole. Its declarations come from tsconfig.core.json.
    ...common,
    input: 'src/core.ts',
    // Bare specifiers (dependencies) stay external; the entry itself has no importer. The Oxc
    // helpers are not a dependency of the package, so they are bundled.
    external: (id, importer) =>
      importer !== undefined && !/^[./\0]/.test(id) && !id.startsWith('@oxc-project/runtime'),
    plugins: [machinaBrowserCompat],
    output: {
      dir: 'dist/core',
      format: 'es',
      preserveModules: true,
      preserveModulesRoot: 'src',
      entryFileNames: '[name].mjs',
      sourcemap: true,
    },
  },
]);
