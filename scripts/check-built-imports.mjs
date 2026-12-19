// Loads the built entries in plain Node and creates a room from each. CI runs this on every Node
// line that has not reached end of life (the `node-import` job in test.yaml), which is the Node
// support policy of the package.
// The core build leaves dependencies external, so a CommonJS dependency imported the wrong way
// (a namespace import of loglevel) loads through a bundler's interop but throws here, and in any
// consumer that runs the files unbundled. Creating a room runs the code of the dependencies that
// the import alone does not reach (machina builds the signal state machine).
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const entries = {
  'dist/livekit-client.esm.mjs': (file) => import(pathToFileURL(file).href),
  'dist/livekit-client.umd.js': (file) => require(file),
  'dist/core/core.mjs': (file) => import(pathToFileURL(file).href),
};
for (const [file, load] of Object.entries(entries)) {
  try {
    const mod = await load(path.join(REPO, file));
    const room = mod.Room ? new mod.Room() : mod.createRoom();
    if (!room.engine.client.machine) {
      throw new Error('the room has no signal state machine');
    }
    console.log(`${file}: ${Object.keys(mod).length} exports`);
  } catch (err) {
    console.error(`${file} failed on Node ${process.version}: ${err.message}`);
    process.exit(1);
  }
}
