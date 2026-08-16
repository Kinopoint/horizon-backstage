import { resolve } from 'node:path';
import {
  readJson,
  readOptionalJson,
  synchronizeRegistry,
  writeRegistryOutputs
} from './lib/media-registry.mjs';

function options(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || value === undefined) throw new Error(`Invalid argument near ${key || 'end of command'}`);
    values[key.slice(2)] = value;
  }
  return values;
}

const args = options(process.argv.slice(2));
const sourceBase = args.source && resolve(args.source);
const baselinePath = args.baseline && resolve(args.baseline);
const registryPath = args.registry && resolve(args.registry);
const outputDirectory = args.output && resolve(args.output);
const mode = args.mode || 'quick';

if (!sourceBase || !baselinePath || !registryPath || !outputDirectory) {
  throw new Error('Usage: node scripts/sync-media-registry.mjs --source <folder> --baseline <manifest.json> --registry <registry.json> --output <folder> [--mode quick|full]');
}

const [baselineManifest, existingRegistry] = await Promise.all([
  readJson(baselinePath),
  readOptionalJson(registryPath)
]);

let lastPercent = -1;
const result = await synchronizeRegistry({
  sourceBase,
  baselineManifest,
  existingRegistry,
  mode,
  onProgress({ current, total }) {
    const percent = Math.floor((current / total) * 100);
    if (percent >= lastPercent + 10 || current === total) {
      console.log(`Scanning ${current}/${total} (${percent}%)`);
      lastPercent = percent;
    }
  }
});

await writeRegistryOutputs({ registryPath, outputDirectory, result });
console.log(JSON.stringify(result.summary, null, 2));
