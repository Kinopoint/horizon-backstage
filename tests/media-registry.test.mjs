import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import {
  SOURCE_GROUPS,
  normalizeFinderTag,
  parseSourceIdentity,
  readFinderTags,
  reconcileFinderTags,
  seedRegistry,
  synchronizeRegistry,
  writeRegistryOutputs
} from '../scripts/lib/media-registry.mjs';

const exec = promisify(execFile);

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function makeVideo(path, duration, creationTime) {
  await exec(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=black:s=64x96:r=25',
    '-t', String(duration), '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-metadata', `creation_time=${creationTime}`, path
  ]);
}

async function setFinderTags(path, tags, temporary) {
  const plistPath = join(temporary, 'finder-tags.plist');
  const strings = tags.map((tag) => `    <string>${tag}</string>`).join('\n');
  await writeFile(plistPath, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <array>
${strings}
  </array>
</plist>\n`);
  await exec('/usr/bin/plutil', ['-convert', 'binary1', plistPath]);
  const payload = (await readFile(plistPath)).toString('hex');
  await exec('/usr/bin/xattr', ['-wx', 'com.apple.metadata:_kMDItemUserTags', payload, path]);
}

async function baselineRecord(sourceBase, sourceGroup, filename) {
  const path = join(sourceBase, sourceGroup, filename);
  const fileStat = await stat(path);
  const identity = parseSourceIdentity(sourceGroup, filename);
  const [, hour, minute, second] = filename.match(/A\d{6}_(\d{2})(\d{2})(\d{2})/);
  const { stdout } = await exec(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type,width,height', '-of', 'json', path
  ]);
  const probe = JSON.parse(stdout);
  const video = probe.streams.find(({ codec_type }) => codec_type === 'video');
  return {
    assetId: `LEGACY-${identity.fileNumber}`,
    sourceGroup,
    fileNumber: identity.fileNumber,
    fileSequence: identity.fileSequence,
    captureTimeDublin: `2026-07-10T${hour}:${minute}:${second}+01:00`,
    captureTimeUtc: identity.capture.toISOString(),
    captureTimeSource: identity.captureTimeSource,
    captureTimeConfidence: 'high',
    relativePath: `${sourceGroup}/${filename}`,
    filename,
    type: 'video',
    bytes: fileStat.size,
    sha256: await sha256File(path),
    filesystemCreatedAt: fileStat.birthtime.toISOString(),
    filesystemModifiedAt: fileStat.mtime.toISOString(),
    containerCreatedAt: probe.format.tags.creation_time,
    width: video.width,
    height: video.height,
    rawWidth: video.width,
    rawHeight: video.height,
    rotationDegrees: 0,
    orientation: video.width > video.height ? 'landscape' : 'portrait',
    durationSeconds: Number(Number(probe.format.duration).toFixed(3)),
    fps: 25,
    videoCodec: 'h264',
    audioCodec: null
  };
}

test('registry preserves capture identity across real edits, moves, additions and missing files', async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'horizon-registry-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const sourceBase = join(temporary, 'source');
  for (const group of SOURCE_GROUPS) await mkdir(join(sourceBase, group), { recursive: true });

  const filenames = [
    'A_0004D117A260710_174447IE_CANON.MP4',
    'A_0004D118A260710_174836IE_CANON.MP4',
    'A_0004D119A260710_174900IE_CANON.MP4'
  ];
  for (const [index, filename] of filenames.entries()) {
    await makeVideo(join(sourceBase, 'Canon r50 Video', filename), 2 + index / 10, `2026-07-10T16:${44 + index * 2}:48Z`);
  }
  const baseline = {
    schemaVersion: 2,
    createdAt: '2026-08-09T12:00:00.000Z',
    collectionSha256: 'baseline-test',
    sourceGroups: SOURCE_GROUPS,
    records: await Promise.all(filenames.map((filename) => baselineRecord(sourceBase, 'Canon r50 Video', filename)))
  };

  const initial = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    mode: 'quick',
    scannedAt: '2026-08-09T12:05:00.000Z'
  });
  assert.equal(initial.summary.filesDiscovered, 3);
  assert.equal(initial.summary.hashedFiles, 0);
  assert.equal(initial.summary.original, 3);

  const editedPath = join(sourceBase, 'Canon r50 Video', filenames[0]);
  await makeVideo(editedPath, 1, '2026-08-16T10:05:55Z');
  await rm(join(sourceBase, 'Canon r50 Video', filenames[1]));
  const movedName = 'renamed-119.MP4';
  await rename(join(sourceBase, 'Canon r50 Video', filenames[2]), join(sourceBase, 'Canon r50 Video', movedName));
  const newName = 'A_0004D120A260710_175100IE_CANON.MP4';
  await makeVideo(join(sourceBase, 'Canon r50 Video', newName), 0.8, '2026-07-10T16:51:01Z');
  await writeFile(join(sourceBase, 'Canon r50 Video', `._${filenames[0]}`), Buffer.alloc(4096));

  const legacyRegistry = structuredClone(initial.registry);
  legacyRegistry.schemaVersion = 1;
  for (const record of legacyRegistry.records) {
    delete record.finderTags;
    delete record.finderTagsScannedAt;
    delete record.workflowStatus;
  }

  const updated = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    existingRegistry: legacyRegistry,
    mode: 'quick',
    scannedAt: '2026-08-16T11:10:00.000Z'
  });
  const byId = Object.fromEntries(updated.registry.records.map((record) => [record.mediaId, record]));
  assert.equal(byId['CANON-0004D117'].status, 'edited');
  assert.equal(byId['CANON-0004D117'].change, 'edited');
  assert.equal(byId['CANON-0004D117'].revisions.length, 2);
  assert.equal(byId['CANON-0004D117'].captureTimeDublin, '2026-07-10T17:44:47+01:00');
  assert.equal(byId['CANON-0004D118'].status, 'missing');
  assert.equal(byId['CANON-0004D119'].status, 'original');
  assert.equal(byId['CANON-0004D119'].change, 'moved');
  assert.equal(byId['CANON-0004D119'].currentRelativePath, `Canon r50 Video/${movedName}`);
  assert.equal(byId['CANON-0004D120'].status, 'new');
  assert.equal(updated.summary.ignoredFiles, 1);
  assert.equal(updated.summary.conflicts, 0);
  assert.equal(updated.registry.schemaVersion, 2);

  const registryPath = join(temporary, 'registry', 'registry.json');
  const outputDirectory = join(temporary, 'registry', 'latest');
  await writeRegistryOutputs({ registryPath, outputDirectory, result: updated });
  const changes = await readFile(join(outputDirectory, 'changes.csv'), 'utf8');
  const history = await readFile(join(outputDirectory, 'history.csv'), 'utf8');
  const timeline = await readFile(join(outputDirectory, 'timeline-current.csv'), 'utf8');
  assert.match(changes, /CANON-0004D117,edited/);
  assert.match(changes, /CANON-0004D118,missing/);
  assert.match(timeline, /2026-07-10T17:44:47\+01:00,[^\n]*CANON-0004D117,edited/);
  assert.match(history, /CANON-0004D117,edited/);
  assert.match(history, /CANON-0004D119,moved/);

  const editedRecord = byId['CANON-0004D117'];
  const editedRevision = editedRecord.revisions.find(({ revisionId }) => revisionId === editedRecord.currentRevisionId);
  const releaseManifest = join(temporary, 'release.ndjson');
  const curationPath = join(temporary, 'curation.json');
  const galleryPath = join(temporary, 'gallery.json');
  const privateManifestPath = join(temporary, 'release-source.json');
  await writeFile(releaseManifest, `${JSON.stringify({
    id: 'canon-117',
    type: 'video',
    src: 'assets/media/video/canon-117.mp4',
    poster: 'assets/media/posters/canon-117.webp',
    shareSrc: 'assets/media/video/canon-117.mp4',
    width: editedRevision.width,
    height: editedRevision.height,
    duration: editedRevision.durationSeconds,
    capturedAtRaw: '2026-08-16 10:05:55 +0000',
    sourceName: filenames[0],
    sourceSha256: editedRevision.sha256
  })}\n`);
  await writeFile(curationPath, `${JSON.stringify({ 'canon-117': { title: 'Stable registry example' } })}\n`);
  await exec(process.execPath, [
    join(process.cwd(), 'scripts/write-gallery-data.mjs'),
    releaseManifest, curationPath, galleryPath, privateManifestPath, registryPath
  ]);
  const gallery = JSON.parse(await readFile(galleryPath, 'utf8'));
  const privateManifest = JSON.parse(await readFile(privateManifestPath, 'utf8'));
  assert.equal(gallery[0].capturedAt, '2026-07-10T16:44:47.000Z');
  assert.equal(gallery[0].dateSource, 'source-registry');
  assert.equal(gallery[0].mediaId, 'CANON-0004D117');
  assert.equal(gallery[0].fileNumber, '0004D117');
  assert.equal(privateManifest[0].revisionId, editedRecord.currentRevisionId);

  await utimes(editedPath, new Date('2026-08-16T11:15:00.000Z'), new Date('2026-08-16T11:15:00.000Z'));
  const touched = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    existingRegistry: updated.registry,
    mode: 'quick',
    scannedAt: '2026-08-16T11:20:00.000Z'
  });
  assert.equal(touched.summary.hashedFiles, 1);
  assert.equal(touched.summary.changes, 0);

  const repeat = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    existingRegistry: touched.registry,
    mode: 'quick',
    scannedAt: '2026-08-16T11:25:00.000Z'
  });
  assert.equal(repeat.summary.hashedFiles, 0);
  assert.equal(repeat.summary.changes, 0);
  assert.equal(repeat.registry.records.find(({ mediaId }) => mediaId === 'CANON-0004D117').status, 'edited');
});

test('duplicate camera numbers receive deterministic unique stable ids', () => {
  const baseline = {
    createdAt: '2026-08-09T12:00:00.000Z',
    records: [
      { sourceGroup: 'JPG', fileNumber: '0515', fileSequence: 515, relativePath: 'JPG/IMG_0515.JPG', type: 'photo', sha256: 'a'.repeat(64), bytes: 10, captureTimeDublin: '2026-07-10T10:00:00+01:00', captureTimeUtc: '2026-07-10T09:00:00.000Z' },
      { sourceGroup: 'JPG', fileNumber: '0515', fileSequence: 515, relativePath: 'JPG/IMG_0515 copy.JPG', type: 'photo', sha256: 'b'.repeat(64), bytes: 11, captureTimeDublin: '2026-07-10T10:00:01+01:00', captureTimeUtc: '2026-07-10T09:00:01.000Z' }
    ]
  };
  const registry = seedRegistry(baseline, '/source', '2026-08-09T12:00:00.000Z');
  assert.deepEqual(registry.records.map(({ mediaId }) => mediaId), ['JPG-0515', 'JPG-0515-2']);
});

test('normalizes multiple Finder colors and reconciles tag history independently from revisions', () => {
  const purple = normalizeFinderTag('Лиловый\n3');
  const blue = normalizeFinderTag('Синий\n4');
  assert.deepEqual(purple, { name: 'Лиловый', colorCode: 3, color: 'purple' });
  assert.deepEqual(blue, { name: 'Синий', colorCode: 4, color: 'blue' });

  const record = {
    currentRevisionId: 'CANON-TEST@123456789abc',
    finderTags: [],
    finderTagsScannedAt: null,
    workflowStatus: 'unselected',
    events: []
  };
  const added = reconcileFinderTags(record, [purple, blue], '2026-08-16T12:00:00.000Z', 'Canon r50 Video/test.MP4');
  assert.equal(added.length, 2);
  assert.equal(record.workflowStatus, 'selected-for-edit');
  assert.equal(record.currentRevisionId, 'CANON-TEST@123456789abc');

  const removed = reconcileFinderTags(record, [blue], '2026-08-16T12:05:00.000Z', 'Canon r50 Video/test.MP4');
  assert.deepEqual(removed.map(({ type, tagName }) => [type, tagName]), [['tag-removed', 'Лиловый']]);
  assert.equal(record.workflowStatus, 'unselected');
});

test('reads real macOS Finder xattrs and builds the selected-for-edit queue', {
  skip: process.platform !== 'darwin' && 'Finder tags are available only on macOS'
}, async (t) => {
  const temporary = await mkdtemp(join(tmpdir(), 'horizon-finder-tags-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const sourceBase = join(temporary, 'source');
  for (const group of SOURCE_GROUPS) await mkdir(join(sourceBase, group), { recursive: true });
  const filename = 'A_0004D117A260710_174447IE_CANON.MP4';
  const videoPath = join(sourceBase, 'Canon r50 Video', filename);
  await makeVideo(videoPath, 0.5, '2026-07-10T16:44:47Z');
  const baseline = {
    schemaVersion: 2,
    createdAt: '2026-08-16T12:00:00.000Z',
    collectionSha256: 'finder-tag-test',
    sourceGroups: SOURCE_GROUPS,
    records: [await baselineRecord(sourceBase, 'Canon r50 Video', filename)]
  };
  const initial = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    scannedAt: '2026-08-16T12:01:00.000Z'
  });
  assert.equal(initial.summary.selectedForEdit, 0);

  await setFinderTags(videoPath, ['Лиловый\n3', 'Синий\n4'], temporary);
  const observation = await readFinderTags(videoPath);
  assert.deepEqual(observation.tags.map(({ name, color }) => [name, color]), [
    ['Лиловый', 'purple'],
    ['Синий', 'blue']
  ]);
  const selected = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    existingRegistry: initial.registry,
    scannedAt: '2026-08-16T12:02:00.000Z'
  });
  assert.equal(selected.summary.selectedForEdit, 1);
  assert.equal(selected.summary.tagsAddedThisScan, 2);
  assert.equal(selected.summary.changes, 0);
  assert.equal(selected.registry.records[0].revisions.length, 1);

  const registryPath = join(temporary, 'registry', 'registry.json');
  const outputDirectory = join(temporary, 'registry', 'latest');
  await writeRegistryOutputs({ registryPath, outputDirectory, result: selected });
  const queue = await readFile(join(outputDirectory, 'selection-queue.csv'), 'utf8');
  const currentTags = await readFile(join(outputDirectory, 'tags-current.csv'), 'utf8');
  const history = await readFile(join(outputDirectory, 'history.csv'), 'utf8');
  assert.match(queue, /day-1,День 1,2026-07-10/);
  assert.match(queue, /CANON-0004D117/);
  assert.match(currentTags, /Лиловый,purple,3/);
  assert.match(currentTags, /Синий,blue,4/);
  assert.match(history, /tag-added[^\n]*Лиловый,purple,3/);

  await exec('/usr/bin/xattr', ['-d', 'com.apple.metadata:_kMDItemUserTags', videoPath]);
  const unselected = await synchronizeRegistry({
    sourceBase,
    baselineManifest: baseline,
    existingRegistry: selected.registry,
    scannedAt: '2026-08-16T12:03:00.000Z'
  });
  assert.equal(unselected.summary.selectedForEdit, 0);
  assert.equal(unselected.summary.tagsRemovedThisScan, 2);
  assert.equal(unselected.summary.changes, 0);
  assert.equal(unselected.registry.records[0].revisions.length, 1);
});
