import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const [
  manifestPath,
  curationPath = 'assets/data/gallery-curation.json',
  outputPath = 'assets/data/gallery.json',
  privateManifestPath = '.private/release-source-manifest.json',
  registryPath
] = process.argv.slice(2);
if (!manifestPath) throw new Error('Manifest path is required');

const days = {
  '2026-07-08': { festivalDay: 'setup', dayLabel: 'Setup', dayDate: 'Wednesday 8 July' },
  '2026-07-09': { festivalDay: 'setup', dayLabel: 'Setup', dayDate: 'Thursday 9 July' },
  '2026-07-10': { festivalDay: 'day-1', dayLabel: 'Day 1', dayDate: 'Friday 10 July' },
  '2026-07-11': { festivalDay: 'day-2', dayLabel: 'Day 2', dayDate: 'Saturday 11 July' },
  '2026-07-12': { festivalDay: 'day-3', dayLabel: 'Day 3', dayDate: 'Sunday 12 July' }
};
const dayOrder = { setup: 0, 'day-1': 1, 'day-2': 2, 'day-3': 3 };
const localFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
});

function metadataDate(value) {
  if (!value || value === '(null)') return null;
  return new Date(value.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) \+0000$/, '$1T$2Z'));
}

function eventDate(date) {
  const parts = Object.fromEntries(localFormatter.formatToParts(date).map(({ type, value }) => [type, value]));
  const calendarDate = `${parts.year}-${parts.month}-${parts.day}`;
  if (Number(parts.hour) >= 4) return calendarDate;
  const previous = new Date(`${calendarDate}T12:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

function fileNumber(sourceName, id) {
  const sourceMatch = sourceName.match(/(?:img|mvi)[_-]?(\d{3,6}(?:-\d+)?)/i);
  if (sourceMatch) return sourceMatch[1];
  const idMatch = id.match(/(?:img|mvi)-(\d{3,6}(?:-\d+)?)/i);
  if (idMatch) return idMatch[1];
  const droneMatch = id.match(/-(\d{4})-d$/i);
  return droneMatch?.[1] || null;
}

const rawLines = (await readFile(manifestPath, 'utf8')).trim().split('\n').filter(Boolean);
if (!rawLines.length) throw new Error('Manifest contains no media');
const records = rawLines.map((line) => JSON.parse(line));
const curation = JSON.parse(await readFile(curationPath, 'utf8'));
const registry = registryPath
  ? JSON.parse(await readFile(registryPath, 'utf8'))
  : null;

const registryByHash = new Map();
const registryByFilename = new Map();
if (registry) {
  for (const record of registry.records) {
    for (const revision of record.revisions) registryByHash.set(revision.sha256, { record, revision });
    for (const relativePath of new Set([record.currentRelativePath, ...record.aliases])) {
      const filename = relativePath?.split('/').at(-1);
      if (!filename) continue;
      const matches = registryByFilename.get(filename) || new Map();
      matches.set(record.mediaId, record);
      registryByFilename.set(filename, matches);
    }
  }
}

function registryLink(sourceName, sourceSha256) {
  const hashMatch = registryByHash.get(sourceSha256);
  if (hashMatch) return hashMatch;
  const nameMatches = [...(registryByFilename.get(sourceName)?.values() || [])];
  if (nameMatches.length !== 1) return null;
  const record = nameMatches[0];
  const revision = record.revisions.find(({ revisionId }) => revisionId === record.currentRevisionId);
  return revision ? { record, revision } : null;
}

const ids = records.map(({ id }) => id);
const hashes = records.map(({ sourceSha256 }) => sourceSha256);
if (new Set(ids).size !== ids.length) throw new Error('Manifest contains duplicate media ids');
if (new Set(hashes).size !== hashes.length) throw new Error('Manifest contains duplicate source files');

const missingCuration = ids.filter((id) => !curation[id]);
const unusedCuration = Object.keys(curation).filter((id) => !ids.includes(id));
if (missingCuration.length) throw new Error(`Missing curation: ${missingCuration.join(', ')}`);
if (unusedCuration.length) throw new Error(`Curation references absent media: ${unusedCuration.join(', ')}`);

const sourceManifest = records.map(({ id, type, sourceName, sourceSha256 }) => {
  const link = registryLink(sourceName, sourceSha256);
  return {
    id,
    type,
    sourceName,
    sourceSha256,
    mediaId: link?.record.mediaId || null,
    revisionId: link?.revision.revisionId || null,
    captureTimeUtc: link?.record.captureTimeUtc || null
  };
});
const media = records.map(({ capturedAtRaw, sourceName, sourceSha256, ...item }) => {
  if (!['photo', 'video'].includes(item.type)) throw new Error(`${item.id}: unsupported media type`);
  if (!Number.isInteger(item.width) || item.width <= 0 || !Number.isInteger(item.height) || item.height <= 0) {
    throw new Error(`${item.id}: invalid output dimensions`);
  }
  const entry = curation[item.id];
  const link = registryLink(sourceName, sourceSha256);
  const title = entry.title?.trim();
  if (!title) throw new Error(`${item.id}: missing curated title`);
  const date = entry.capturedAt
    ? new Date(entry.capturedAt)
    : link?.record.captureTimeUtc
      ? new Date(link.record.captureTimeUtc)
      : metadataDate(capturedAtRaw);
  if (!date || Number.isNaN(date.valueOf())) throw new Error(`${item.id}: missing valid capture date`);
  const dayKey = eventDate(date);
  const day = days[dayKey];
  if (!day) throw new Error(`${item.id}: event date ${dayKey} is outside the festival archive`);
  const mediaKind = item.type === 'video' ? 'film' : 'photograph';
  return {
    ...item,
    title,
    description: `${title}, an official Horizon Festival Ballybunion 2026 ${mediaKind}.`,
    alt: `${title} at Horizon Festival Ballybunion 2026`,
    capturedAt: date.toISOString(),
    dateSource: entry.capturedAt ? 'curated' : link ? 'source-registry' : 'metadata',
    mediaId: link?.record.mediaId || item.id,
    fileNumber: link?.record.fileNumber || fileNumber(sourceName, item.id),
    orientation: item.width === item.height ? 'square' : item.width > item.height ? 'landscape' : 'portrait',
    sharePath: `media/${item.id}/`,
    ...day
  };
}).sort((a, b) => dayOrder[a.festivalDay] - dayOrder[b.festivalDay]
  || a.capturedAt.localeCompare(b.capturedAt)
  || a.id.localeCompare(b.id));

const duplicateTitles = media.map(({ title }) => title).filter((title, index, titles) => titles.indexOf(title) !== index);
if (duplicateTitles.length) throw new Error(`Duplicate titles: ${[...new Set(duplicateTitles)].join(', ')}`);

await mkdir(dirname(outputPath), { recursive: true });
await mkdir(dirname(privateManifestPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(media, null, 2)}\n`);
await writeFile(privateManifestPath, `${JSON.stringify(sourceManifest, null, 2)}\n`);
console.log(`Wrote ${media.length} curated gallery records; source provenance remains private`);
if (registry) console.log(`Linked ${sourceManifest.filter(({ mediaId }) => mediaId).length}/${records.length} release records to stable source-media ids`);
