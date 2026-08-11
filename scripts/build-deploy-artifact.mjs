import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const destination = 'dist';
const files = [
  '.nojekyll', '404.html', 'index.html', 'robots.txt', 'site.webmanifest', 'sitemap.xml',
  'around-ballybunion', 'photo-usage', 'privacy', 'media',
  'assets/brand', 'assets/css', 'assets/js', 'assets/media', 'assets/data/gallery.json'
];

await rm(destination, { recursive: true, force: true });
for (const source of files) {
  const target = join(destination, source);
  await mkdir(dirname(target), { recursive: true });
  await cp(source, target, { recursive: true });
}

const gallery = JSON.parse(await readFile('assets/data/gallery.json', 'utf8'));
const release = {
  mediaCount: gallery.length,
  builtFromCommit: process.env.GITHUB_SHA || null
};
await writeFile(join(destination, 'release.json'), `${JSON.stringify(release, null, 2)}\n`);
console.log(`Built deploy artifact with ${gallery.length} media records`);
