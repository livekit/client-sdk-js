// @ts-check
import terser from '@rollup/plugin-terser';
import { defineConfig } from 'rolldown';
import { dts } from 'rolldown-plugin-dts';
import packageJson from './package.json' with { type: 'json' };

// Oxc, inside Rolldown, removes types per file and checks nothing, so `isolatedModules` in
// tsconfig.json is on. The `declarations()` configs below are the type check: rolldown-plugin-dts
// runs TypeScript 7 on the whole tsconfig, fails the build on a type error and writes one bundled
// declaration file per entry.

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

/** Bare specifiers (dependencies) stay external; the entry itself has no importer. */
const isDependency = (/** @type {string} */ id, /** @type {string | undefined} */ importer) =>
  importer !== undefined && !/^[./\0]/.test(id);

/**
 * One bundled declaration file for an entry, at `dist/<dir>/<entry path below src>.d.ts`.
 * @param {string} input
 * @param {string} dir
 * @param {string} tsconfig its `lib` and `stripInternal` apply; `typecheck` covers all its files
 * @param {boolean} [typecheck]
 * @returns {import('rolldown').RolldownOptions}
 */
const declarations = (input, dir, tsconfig, typecheck = true) => ({
  // `./`: the plugin resolves the entry again with an importer, and a bare path would be external
  input: { [input.replace(/^src\/|\.ts$/g, '')]: `./${input}` },
  external: isDependency,
  plugins: [
    dts({
      generator: 'tsgo',
      dtsOnly: true,
      tsconfig,
      typecheck,
      // `typescript` resolves to TypeScript 6 here (for downlevel-dts and typescript-eslint)
      tsgo: { moduleUrl: import.meta.resolve('@typescript/native') },
    }),
  ],
  output: { dir: `dist/${dir}`, format: 'es' },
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
    // bundler drops unused modules whole.
    ...common,
    input: 'src/core.ts',
    // The Oxc helpers are not a dependency of the package, so they are bundled.
    external: (id, importer) =>
      isDependency(id, importer) && !id.startsWith('@oxc-project/runtime'),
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
  declarations('src/index.ts', 'src', './tsconfig.json'),
  // the worker tsconfigs check the same files again with the `WebWorker` lib
  declarations('src/e2ee/worker/e2ee.worker.ts', 'src', './src/e2ee/worker/tsconfig.json'),
  declarations(
    'src/frameMetadata/worker/frameMetadata.worker.ts',
    'src',
    './src/frameMetadata/worker/tsconfig.json',
  ),
  // `@internal` members stripped (tsconfig.core.json); the main entry checked the same files
  declarations('src/core.ts', 'core/types/src', './tsconfig.core.json', false),
]);
