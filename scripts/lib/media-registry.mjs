import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { basename, dirname, extname, join, relative } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const SOURCE_GROUPS = ['JPG', 'MP4', 'Canon r50 Video', 'DRON'];
const ALLOWED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.mp4']);
const GROUP_CODES = { JPG: 'JPG', MP4: 'MVI', 'Canon r50 Video': 'CANON', DRON: 'DJI' };
const REGISTRY_SCHEMA_VERSION = 2;
const FINDER_TAG_ATTRIBUTE = 'com.apple.metadata:_kMDItemUserTags';
const FINDER_COLORS = {
  0: 'none',
  1: 'gray',
  2: 'green',
  3: 'purple',
  4: 'blue',
  5: 'yellow',
  6: 'red',
  7: 'orange'
};
const SELECTED_FOR_EDIT_COLOR = 'purple';
const FESTIVAL_DAYS = {
  '2026-07-08': { festivalDay: 'setup', dayLabel: 'Подготовка' },
  '2026-07-09': { festivalDay: 'setup', dayLabel: 'Подготовка' },
  '2026-07-10': { festivalDay: 'day-1', dayLabel: 'День 1' },
  '2026-07-11': { festivalDay: 'day-2', dayLabel: 'День 2' },
  '2026-07-12': { festivalDay: 'day-3', dayLabel: 'День 3' }
};

function pipeToProcess(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      reject(new Error(`${command} exited with ${code}: ${Buffer.concat(stderr).toString('utf8').trim()}`));
    });
    child.stdin.end(input);
  });
}

export function normalizeFinderTag(value) {
  if (typeof value !== 'string' || !value.length) throw new Error('Finder tag must be a non-empty string');
  const match = value.match(/^(.*)\n([0-7])$/s);
  const name = (match?.[1] ?? value).trim();
  const colorCode = match ? Number(match[2]) : 0;
  if (!name) throw new Error('Finder tag name is empty');
  return { name, colorCode, color: FINDER_COLORS[colorCode] };
}

export async function readFinderTags(path) {
  if (process.platform !== 'darwin') return { supported: false, tags: [] };
  let stdout;
  try {
    ({ stdout } = await exec('/usr/bin/xattr', ['-px', FINDER_TAG_ATTRIBUTE, path], { maxBuffer: 1024 * 1024 }));
  } catch (error) {
    if (error.code === 1 && /No such xattr/i.test(error.stderr || '')) return { supported: true, tags: [] };
    throw new Error(`${path}: cannot read Finder tags: ${(error.stderr || error.message).trim()}`);
  }
  const hex = stdout.replace(/\s/g, '');
  if (!hex || hex.length % 2 !== 0 || /[^a-f0-9]/i.test(hex)) throw new Error(`${path}: invalid Finder tag payload`);
  const json = await pipeToProcess('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], Buffer.from(hex, 'hex'));
  const values = JSON.parse(json);
  if (!Array.isArray(values)) throw new Error(`${path}: Finder tag payload is not an array`);
  const tags = values.map(normalizeFinderTag)
    .sort((a, b) => a.colorCode - b.colorCode || a.name.localeCompare(b.name));
  return { supported: true, tags };
}

function finderTagKey(tag) {
  return `${tag.name}\u0000${tag.colorCode}`;
}

function workflowStatus(tags) {
  return tags.some(({ color }) => color === SELECTED_FOR_EDIT_COLOR) ? 'selected-for-edit' : 'unselected';
}

function validDate(value) {
  if (!value || value === '(null)') return null;
  const normalized = String(value).replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) \+0000$/, '$1T$2Z');
  const date = new Date(normalized);
  return Number.isNaN(date.valueOf()) ? null : date;
}

function dublinParts(date) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Dublin',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', timeZoneName: 'longOffset'
  });
  return Object.fromEntries(formatter.formatToParts(date).map(({ type, value }) => [type, value]));
}

function formatDublin(date) {
  const parts = dublinParts(date);
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace('GMT', '');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}

function localDublinToDate(dateDigits, timeDigits) {
  const year = dateDigits.length === 6 ? 2000 + Number(dateDigits.slice(0, 2)) : Number(dateDigits.slice(0, 4));
  const dateOffset = dateDigits.length === 6 ? 2 : 4;
  const month = Number(dateDigits.slice(dateOffset, dateOffset + 2));
  const day = Number(dateDigits.slice(dateOffset + 2, dateOffset + 4));
  const hour = Number(timeDigits.slice(0, 2));
  const minute = Number(timeDigits.slice(2, 4));
  const second = Number(timeDigits.slice(4, 6));
  const nominalUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = new Date(nominalUtc);
  for (let iteration = 0; iteration < 2; iteration += 1) {
    const parts = dublinParts(candidate);
    const renderedAsUtc = Date.UTC(
      Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second)
    );
    candidate = new Date(candidate.getTime() + nominalUtc - renderedAsUtc);
  }
  return candidate;
}

function parseFraction(value) {
  if (!value) return null;
  const [numerator, denominator = '1'] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return Number((numerator / denominator).toFixed(3));
}

export function parseSourceIdentity(sourceGroup, filename) {
  if (sourceGroup === 'Canon r50 Video') {
    const match = filename.match(/^A_(\d{4}[A-Z]\d{3})A(\d{6})_(\d{6})[A-Z0-9]*_CANON\.MP4$/i);
    if (!match) return { fileNumber: null, fileSequence: null, capture: null };
    const capture = localDublinToDate(match[2], match[3]);
    return {
      fileNumber: match[1].toUpperCase(),
      fileSequence: Number(match[1].slice(-3)),
      capture,
      captureTimeSource: 'filename:Canon local Europe/Dublin'
    };
  }
  if (sourceGroup === 'DRON') {
    const match = filename.match(/^DJI_(\d{8})(\d{6})_(\d+)_D\.(?:JPG|MP4)$/i);
    if (!match) return { fileNumber: null, fileSequence: null, capture: null };
    const capture = localDublinToDate(match[1], match[2]);
    return {
      fileNumber: match[3],
      fileSequence: Number(match[3]),
      capture,
      captureTimeSource: 'filename:DJI local Europe/Dublin'
    };
  }
  if (sourceGroup === 'MP4') {
    const match = filename.match(/^MVI_(\d+)\.MP4$/i);
    return {
      fileNumber: match?.[1] || null,
      fileSequence: match ? Number(match[1]) : null,
      capture: null
    };
  }
  const match = filename.match(/^IMG_(\d+).*\.(?:JPG|JPEG)$/i);
  return {
    fileNumber: match?.[1] || null,
    fileSequence: match ? Number(match[1]) : null,
    capture: null
  };
}

function sha256File(path) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function assertStableFile(file) {
  const after = await stat(file.absolutePath);
  if (after.size !== file.bytes || after.mtime.toISOString() !== file.mtime) {
    throw new Error(`${file.relativePath}: file changed during scan; wait for the editor to finish and run the scan again`);
  }
}

async function sha256StableFile(file) {
  const sha256 = await sha256File(file.absolutePath);
  await assertStableFile(file);
  return sha256;
}

async function videoMetadata(path, ffprobePath) {
  const { stdout } = await exec(ffprobePath, [
    '-v', 'error',
    '-show_entries', 'format=duration:format_tags=creation_time:stream=codec_type,codec_name,width,height,r_frame_rate:stream_tags=creation_time,rotate:stream_side_data=rotation',
    '-of', 'json', path
  ], { maxBuffer: 4 * 1024 * 1024 });
  const probe = JSON.parse(stdout);
  const video = probe.streams?.find((stream) => stream.codec_type === 'video') || {};
  const audio = probe.streams?.find((stream) => stream.codec_type === 'audio') || {};
  const rawWidth = Number(video.width) || null;
  const rawHeight = Number(video.height) || null;
  const rotationDegrees = Number(video.tags?.rotate ?? video.side_data_list?.[0]?.rotation ?? 0) || 0;
  const rotated = Math.abs(rotationDegrees) % 180 === 90;
  const width = rotated ? rawHeight : rawWidth;
  const height = rotated ? rawWidth : rawHeight;
  return {
    width,
    height,
    rawWidth,
    rawHeight,
    rotationDegrees,
    orientation: width === height ? 'square' : width > height ? 'landscape' : 'portrait',
    durationSeconds: Number(Number(probe.format?.duration || 0).toFixed(3)) || null,
    fps: parseFraction(video.r_frame_rate),
    videoCodec: video.codec_name || null,
    audioCodec: audio.codec_name || null,
    containerCreatedAt: probe.format?.tags?.creation_time || video.tags?.creation_time || null
  };
}

async function imageMetadata(path) {
  if (process.platform !== 'darwin') return {};
  const { stdout } = await exec('/usr/bin/mdls', [
    '-name', 'kMDItemContentCreationDate', '-name', 'kMDItemPixelWidth',
    '-name', 'kMDItemPixelHeight', '-name', 'kMDItemOrientation',
    '-name', 'kMDItemAcquisitionModel', path
  ], { maxBuffer: 1024 * 1024 });
  const value = (key) => stdout.match(new RegExp(`${key}\\s*=\\s*(.+)`))?.[1]?.trim() || null;
  const number = (key) => Number(value(key)) || null;
  const width = number('kMDItemPixelWidth');
  const height = number('kMDItemPixelHeight');
  const embeddedCreatedAt = value('kMDItemContentCreationDate');
  return {
    width,
    height,
    orientation: width === height ? 'square' : width > height ? 'landscape' : 'portrait',
    metadataOrientation: number('kMDItemOrientation'),
    cameraModel: value('kMDItemAcquisitionModel')?.replace(/^"|"$/g, '') || null,
    embeddedCreatedAt: embeddedCreatedAt === '(null)' ? null : embeddedCreatedAt
  };
}

async function inspectRevision(file, sha256, detectedAt, kind, ffprobePath) {
  const metadata = file.type === 'video'
    ? await videoMetadata(file.absolutePath, ffprobePath)
    : await imageMetadata(file.absolutePath);
  await assertStableFile(file);
  return {
    revisionId: null,
    kind,
    detectedAt,
    sha256,
    bytes: file.bytes,
    relativePath: file.relativePath,
    filesystemCreatedAt: file.birthtime,
    filesystemModifiedAt: file.mtime,
    ...metadata
  };
}

function revisionFromBaseline(record, mediaId, detectedAt) {
  return {
    revisionId: `${mediaId}@${record.sha256.slice(0, 12)}`,
    kind: 'original',
    detectedAt,
    sha256: record.sha256,
    bytes: record.bytes,
    relativePath: record.relativePath,
    filesystemCreatedAt: record.filesystemCreatedAt,
    filesystemModifiedAt: record.filesystemModifiedAt,
    embeddedCreatedAt: record.embeddedCreatedAt || null,
    containerCreatedAt: record.containerCreatedAt || null,
    width: record.width || null,
    height: record.height || null,
    rawWidth: record.rawWidth || null,
    rawHeight: record.rawHeight || null,
    rotationDegrees: record.rotationDegrees || 0,
    metadataOrientation: record.metadataOrientation || null,
    orientation: record.orientation || null,
    cameraModel: record.cameraModel || null,
    durationSeconds: record.durationSeconds || null,
    fps: record.fps || null,
    videoCodec: record.videoCodec || null,
    audioCodec: record.audioCodec || null
  };
}

function baseMediaId(record) {
  const code = GROUP_CODES[record.sourceGroup] || 'MEDIA';
  return `${code}-${record.fileNumber || `UNNUMBERED-${createHash('sha1').update(record.relativePath).digest('hex').slice(0, 8)}`}`;
}

export function seedRegistry(baselineManifest, sourceBase, createdAt = new Date().toISOString()) {
  if (!Array.isArray(baselineManifest.records) || !baselineManifest.records.length) {
    throw new Error('Baseline manifest contains no records');
  }
  const groups = new Map();
  for (const record of baselineManifest.records) {
    const base = baseMediaId(record);
    const matches = groups.get(base) || [];
    matches.push(record);
    groups.set(base, matches);
  }
  const records = [];
  for (const [base, matches] of groups) {
    matches.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    for (const [index, record] of matches.entries()) {
      const mediaId = index === 0 ? base : `${base}-${index + 1}`;
      const revision = revisionFromBaseline(record, mediaId, baselineManifest.createdAt || createdAt);
      records.push({
        mediaId,
        legacyAssetId: record.assetId || null,
        sourceGroup: record.sourceGroup,
        fileNumber: record.fileNumber,
        fileSequence: record.fileSequence,
        type: record.type,
        originalRelativePath: record.relativePath,
        currentRelativePath: record.relativePath,
        aliases: [record.relativePath],
        captureTimeDublin: record.captureTimeDublin,
        captureTimeUtc: record.captureTimeUtc,
        captureTimeSource: record.captureTimeSource,
        captureTimeConfidence: record.captureTimeConfidence,
        currentRevisionId: revision.revisionId,
        currentFile: {
          relativePath: record.relativePath,
          bytes: record.bytes,
          filesystemCreatedAt: record.filesystemCreatedAt,
          filesystemModifiedAt: record.filesystemModifiedAt
        },
        status: 'original',
        change: 'baseline',
        lastSeenAt: baselineManifest.createdAt || createdAt,
        missingSince: null,
        needsReview: false,
        finderTags: [],
        finderTagsScannedAt: null,
        workflowStatus: 'unselected',
        events: [],
        revisions: [revision]
      });
    }
  }
  records.sort((a, b) => a.mediaId.localeCompare(b.mediaId));
  return {
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    createdAt,
    updatedAt: createdAt,
    sourceBase,
    baselineCreatedAt: baselineManifest.createdAt || null,
    baselineCollectionSha256: baselineManifest.collectionSha256 || null,
    sourceGroups: baselineManifest.sourceGroups || SOURCE_GROUPS,
    records
  };
}

async function walkSource(sourceBase) {
  const files = [];
  const ignored = [];
  async function walk(sourceGroup, directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(sourceGroup, absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = extname(entry.name).toLowerCase();
      if (entry.name.startsWith('._') || entry.name === '.DS_Store' || !ALLOWED_EXTENSIONS.has(extension)) {
        ignored.push({ sourceGroup, relativePath: relative(sourceBase, absolutePath), reason: entry.name.startsWith('._') ? 'AppleDouble metadata' : extension || 'no extension' });
        continue;
      }
      const fileStat = await stat(absolutePath);
      files.push({
        sourceGroup,
        absolutePath,
        relativePath: relative(sourceBase, absolutePath),
        filename: basename(absolutePath),
        type: extension === '.mp4' ? 'video' : 'photo',
        bytes: fileStat.size,
        birthtime: fileStat.birthtime.toISOString(),
        mtime: fileStat.mtime.toISOString()
      });
    }
  }
  for (const sourceGroup of SOURCE_GROUPS) await walk(sourceGroup, join(sourceBase, sourceGroup));
  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return { files, ignored };
}

function currentRevision(record) {
  const revision = record.revisions.find((item) => item.revisionId === record.currentRevisionId);
  if (!revision) throw new Error(`${record.mediaId}: current revision is absent`);
  return revision;
}

function identityKey(sourceGroup, fileNumber) {
  return fileNumber ? `${sourceGroup}:${fileNumber}` : null;
}

function nextMediaId(registry, sourceGroup, fileNumber, relativePath) {
  const base = baseMediaId({ sourceGroup, fileNumber, relativePath });
  const used = new Set(registry.records.map(({ mediaId }) => mediaId));
  if (!used.has(base)) return base;
  let suffix = 2;
  while (used.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function captureForNewFile(file, identity, metadata) {
  const embedded = validDate(metadata.containerCreatedAt || metadata.embeddedCreatedAt);
  const capture = identity.capture || embedded || validDate(file.birthtime) || validDate(file.mtime);
  if (!capture) throw new Error(`${file.relativePath}: no usable capture time`);
  return {
    captureTimeUtc: capture.toISOString(),
    captureTimeDublin: formatDublin(capture),
    captureTimeSource: identity.captureTimeSource || (embedded ? 'embedded/container metadata' : 'filesystem timestamp fallback'),
    captureTimeConfidence: identity.capture ? 'high' : embedded ? 'medium' : 'fallback'
  };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const string = String(value);
  return /[",\n]/.test(string) ? `"${string.replaceAll('"', '""')}"` : string;
}

function csv(columns, rows) {
  return `${[
    columns.join(','),
    ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(','))
  ].join('\n')}\n`;
}

async function atomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporaryPath, path);
}

function clone(value) {
  return structuredClone(value);
}

function migrateRegistry(registry) {
  if (registry.schemaVersion === 1) registry.schemaVersion = 2;
  if (registry.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
    throw new Error(`Unsupported registry schema: ${registry.schemaVersion}`);
  }
  for (const record of registry.records) {
    record.finderTags ||= [];
    record.finderTagsScannedAt ||= null;
    record.workflowStatus = workflowStatus(record.finderTags);
  }
}

export function reconcileFinderTags(record, tags, detectedAt, relativePath) {
  const previous = new Map((record.finderTags || []).map((tag) => [finderTagKey(tag), tag]));
  const current = new Map(tags.map((tag) => [finderTagKey(tag), tag]));
  const events = [];
  for (const [key, tag] of current) {
    if (previous.has(key)) continue;
    events.push({
      type: 'tag-added',
      detectedAt,
      fromRelativePath: relativePath,
      toRelativePath: relativePath,
      revisionId: record.currentRevisionId,
      tagName: tag.name,
      tagColor: tag.color,
      tagColorCode: tag.colorCode
    });
  }
  for (const [key, tag] of previous) {
    if (current.has(key)) continue;
    events.push({
      type: 'tag-removed',
      detectedAt,
      fromRelativePath: relativePath,
      toRelativePath: relativePath,
      revisionId: record.currentRevisionId,
      tagName: tag.name,
      tagColor: tag.color,
      tagColorCode: tag.colorCode
    });
  }
  record.finderTags = [...current.values()];
  record.finderTagsScannedAt = detectedAt;
  record.workflowStatus = workflowStatus(record.finderTags);
  record.events.push(...events);
  return events;
}

function ensureEventHistory(registry) {
  for (const record of registry.records) {
    if (Array.isArray(record.events)) continue;
    record.events = record.revisions.slice(1).map((revision) => ({
      type: revision.kind === 'new' ? 'new' : 'edited',
      detectedAt: revision.detectedAt,
      fromRelativePath: record.originalRelativePath,
      toRelativePath: revision.relativePath,
      revisionId: revision.revisionId
    }));
    if (record.currentRelativePath !== record.originalRelativePath) {
      record.events.push({
        type: 'moved',
        detectedAt: registry.createdAt,
        fromRelativePath: record.originalRelativePath,
        toRelativePath: record.currentRelativePath,
        revisionId: record.currentRevisionId
      });
    }
    if (record.status === 'missing') {
      record.events.push({
        type: 'missing',
        detectedAt: record.missingSince || registry.updatedAt,
        fromRelativePath: record.currentRelativePath,
        toRelativePath: null,
        revisionId: record.currentRevisionId
      });
    }
  }
}

export function validateRegistry(registry) {
  if (registry.schemaVersion !== REGISTRY_SCHEMA_VERSION) throw new Error(`Unsupported registry schema: ${registry.schemaVersion}`);
  if (!Array.isArray(registry.records) || !registry.records.length) throw new Error('Registry contains no records');
  const mediaIds = new Set();
  const activePaths = new Map();
  for (const record of registry.records) {
    if (!record.mediaId || mediaIds.has(record.mediaId)) throw new Error(`Duplicate or missing mediaId: ${record.mediaId || '(empty)'}`);
    mediaIds.add(record.mediaId);
    if (!validDate(record.captureTimeUtc)) throw new Error(`${record.mediaId}: invalid immutable capture time`);
    if (!Array.isArray(record.revisions) || !record.revisions.length) throw new Error(`${record.mediaId}: no revisions`);
    const revisionIds = new Set();
    for (const revision of record.revisions) {
      if (!revision.revisionId || revisionIds.has(revision.revisionId)) throw new Error(`${record.mediaId}: duplicate or missing revisionId`);
      if (!/^[a-f0-9]{64}$/.test(revision.sha256)) throw new Error(`${revision.revisionId}: invalid SHA-256`);
      revisionIds.add(revision.revisionId);
    }
    if (!revisionIds.has(record.currentRevisionId)) throw new Error(`${record.mediaId}: current revision is absent`);
    if (!Array.isArray(record.aliases) || !Array.isArray(record.events)) throw new Error(`${record.mediaId}: aliases or event history is absent`);
    if (!Array.isArray(record.finderTags)) throw new Error(`${record.mediaId}: Finder tags are absent`);
    if (record.workflowStatus !== workflowStatus(record.finderTags)) throw new Error(`${record.mediaId}: invalid workflow status`);
    if (record.status === 'missing') continue;
    if (!record.currentRelativePath || !record.currentFile) throw new Error(`${record.mediaId}: active file observation is absent`);
    const owner = activePaths.get(record.currentRelativePath);
    if (owner) throw new Error(`Current path belongs to multiple records: ${record.currentRelativePath} (${owner}, ${record.mediaId})`);
    activePaths.set(record.currentRelativePath, record.mediaId);
  }
  return true;
}

export async function synchronizeRegistry({
  sourceBase,
  baselineManifest,
  existingRegistry = null,
  mode = 'quick',
  ffprobePath = process.env.FFPROBE_PATH || 'ffprobe',
  scannedAt = new Date().toISOString(),
  onProgress = () => {}
}) {
  if (!['quick', 'full'].includes(mode)) throw new Error(`Unsupported scan mode: ${mode}`);
  const registry = clone(existingRegistry || seedRegistry(baselineManifest, sourceBase, scannedAt));
  migrateRegistry(registry);
  ensureEventHistory(registry);
  const discovery = await walkSource(sourceBase);
  const pathMap = new Map();
  const keyMap = new Map();
  const hashMap = new Map();
  for (const record of registry.records) {
    for (const path of new Set([record.originalRelativePath, record.currentRelativePath, ...record.aliases])) {
      if (path) pathMap.set(path, record);
    }
    const key = identityKey(record.sourceGroup, record.fileNumber);
    if (key) keyMap.set(key, [...(keyMap.get(key) || []), record]);
    for (const revision of record.revisions) {
      const matches = hashMap.get(revision.sha256) || new Map();
      matches.set(record.mediaId, record);
      hashMap.set(revision.sha256, matches);
    }
    record.change = 'unchanged';
    record.needsReview = false;
  }

  const seen = new Set();
  const changes = [];
  const tagChanges = [];
  const conflicts = [];
  let hashedFiles = 0;
  let inspectedFiles = 0;
  let tagScannedFiles = 0;
  let tagReadErrors = 0;

  async function synchronizeFinderTags(record, file) {
    let observation;
    try {
      observation = await readFinderTags(file.absolutePath);
    } catch (error) {
      tagReadErrors += 1;
      record.needsReview = true;
      conflicts.push({
        type: 'finder-tag-read-error',
        relativePath: file.relativePath,
        sourceGroup: file.sourceGroup,
        fileNumber: record.fileNumber,
        candidateMediaIds: record.mediaId,
        message: error.message
      });
      return;
    }
    if (!observation.supported) return;
    tagScannedFiles += 1;
    const events = reconcileFinderTags(record, observation.tags, scannedAt, file.relativePath);
    tagChanges.push(...events.map((event) => ({
      mediaId: record.mediaId,
      change: event.type,
      relativePath: file.relativePath,
      tagName: event.tagName,
      tagColor: event.tagColor,
      tagColorCode: event.tagColorCode
    })));
  }

  for (const [index, file] of discovery.files.entries()) {
    onProgress({ current: index + 1, total: discovery.files.length, file: file.relativePath });
    const identity = parseSourceIdentity(file.sourceGroup, file.filename);
    let record = pathMap.get(file.relativePath) || null;
    const candidates = identity.fileNumber ? keyMap.get(identityKey(file.sourceGroup, identity.fileNumber)) || [] : [];
    let precomputedSha = null;
    if (!record && candidates.length === 1) record = candidates[0];
    if (!record && candidates.length > 1) {
      precomputedSha = await sha256StableFile(file);
      hashedFiles += 1;
      const matches = candidates.filter((candidate) => candidate.revisions.some(({ sha256 }) => sha256 === precomputedSha));
      if (matches.length === 1) record = matches[0];
    }
    if (!record) {
      if (!precomputedSha) {
        precomputedSha = await sha256StableFile(file);
        hashedFiles += 1;
      }
      const hashMatches = [...(hashMap.get(precomputedSha)?.values() || [])];
      if (hashMatches.length === 1) record = hashMatches[0];
    }
    if (!record && candidates.length > 1) {
      conflicts.push({
        type: 'ambiguous-file-number',
        relativePath: file.relativePath,
        sourceGroup: file.sourceGroup,
        fileNumber: identity.fileNumber,
        candidateMediaIds: candidates.map(({ mediaId }) => mediaId).join('|')
      });
    }

    if (!record) {
      const sha256 = precomputedSha;
      const mediaId = nextMediaId(registry, file.sourceGroup, identity.fileNumber, file.relativePath);
      const revision = await inspectRevision(file, sha256, scannedAt, 'new', ffprobePath);
      inspectedFiles += 1;
      revision.revisionId = `${mediaId}@${sha256.slice(0, 12)}`;
      const capture = captureForNewFile(file, identity, revision);
      record = {
        mediaId,
        legacyAssetId: null,
        sourceGroup: file.sourceGroup,
        fileNumber: identity.fileNumber,
        fileSequence: identity.fileSequence,
        type: file.type,
        originalRelativePath: file.relativePath,
        currentRelativePath: file.relativePath,
        aliases: [file.relativePath],
        ...capture,
        currentRevisionId: revision.revisionId,
        currentFile: {
          relativePath: file.relativePath,
          bytes: file.bytes,
          filesystemCreatedAt: file.birthtime,
          filesystemModifiedAt: file.mtime
        },
        status: conflicts.some(({ relativePath }) => relativePath === file.relativePath) ? 'conflict' : 'new',
        change: conflicts.some(({ relativePath }) => relativePath === file.relativePath) ? 'conflict' : 'new',
        lastSeenAt: scannedAt,
        missingSince: null,
        needsReview: conflicts.some(({ relativePath }) => relativePath === file.relativePath),
        finderTags: [],
        finderTagsScannedAt: null,
        workflowStatus: 'unselected',
        events: [{
          type: conflicts.some(({ relativePath }) => relativePath === file.relativePath) ? 'conflict' : 'new',
          detectedAt: scannedAt,
          fromRelativePath: null,
          toRelativePath: file.relativePath,
          revisionId: revision.revisionId
        }],
        revisions: [revision]
      };
      registry.records.push(record);
      pathMap.set(file.relativePath, record);
      const key = identityKey(record.sourceGroup, record.fileNumber);
      if (key) keyMap.set(key, [...(keyMap.get(key) || []), record]);
      const hashMatches = hashMap.get(sha256) || new Map();
      hashMatches.set(record.mediaId, record);
      hashMap.set(sha256, hashMatches);
      seen.add(record.mediaId);
      changes.push({ mediaId: record.mediaId, change: record.change, previousRelativePath: null, currentRelativePath: file.relativePath });
      await synchronizeFinderTags(record, file);
      continue;
    }

    if (seen.has(record.mediaId)) {
      conflicts.push({
        type: 'multiple-current-files-for-media',
        relativePath: file.relativePath,
        sourceGroup: file.sourceGroup,
        fileNumber: identity.fileNumber,
        candidateMediaIds: record.mediaId
      });
      continue;
    }
    seen.add(record.mediaId);
    const previousPath = record.currentRelativePath;
    const previousRevision = currentRevision(record);
    const previousFile = record.currentFile || {
      relativePath: previousPath,
      bytes: previousRevision.bytes,
      filesystemCreatedAt: previousRevision.filesystemCreatedAt,
      filesystemModifiedAt: previousRevision.filesystemModifiedAt
    };
    const moved = previousPath !== file.relativePath;
    const needsHash = mode === 'full'
      || moved
      || previousFile.bytes !== file.bytes
      || previousFile.filesystemModifiedAt !== file.mtime;
    let sha256 = previousRevision.sha256;
    if (needsHash) {
      sha256 = precomputedSha || await sha256StableFile(file);
      if (!precomputedSha) hashedFiles += 1;
    }
    const knownRevision = record.revisions.find((revision) => revision.sha256 === sha256);
    if (!knownRevision) {
      const revision = await inspectRevision(file, sha256, scannedAt, 'edited', ffprobePath);
      inspectedFiles += 1;
      revision.revisionId = `${record.mediaId}@${sha256.slice(0, 12)}`;
      record.revisions.push(revision);
      record.currentRevisionId = revision.revisionId;
      record.status = 'edited';
      record.change = 'edited';
      record.events.push({
        type: 'edited',
        detectedAt: scannedAt,
        fromRelativePath: previousPath,
        toRelativePath: file.relativePath,
        revisionId: revision.revisionId
      });
    } else {
      record.currentRevisionId = knownRevision.revisionId;
      record.status = knownRevision.kind === 'original' ? 'original' : knownRevision.kind;
      const restored = previousRevision.revisionId !== knownRevision.revisionId;
      record.change = restored ? 'restored' : moved ? 'moved' : 'unchanged';
      if (record.change !== 'unchanged') {
        record.events.push({
          type: record.change,
          detectedAt: scannedAt,
          fromRelativePath: previousPath,
          toRelativePath: file.relativePath,
          revisionId: knownRevision.revisionId
        });
      }
    }
    record.currentRelativePath = file.relativePath;
    record.currentFile = {
      relativePath: file.relativePath,
      bytes: file.bytes,
      filesystemCreatedAt: file.birthtime,
      filesystemModifiedAt: file.mtime
    };
    record.aliases = [...new Set([...record.aliases, file.relativePath])].sort();
    record.lastSeenAt = scannedAt;
    record.missingSince = null;
    await synchronizeFinderTags(record, file);
    if (record.change !== 'unchanged') {
      changes.push({ mediaId: record.mediaId, change: record.change, previousRelativePath: previousPath, currentRelativePath: file.relativePath });
    }
  }

  for (const record of registry.records) {
    if (seen.has(record.mediaId)) continue;
    const wasMissing = record.status === 'missing';
    record.status = 'missing';
    record.change = wasMissing ? 'unchanged' : 'missing';
    record.missingSince ||= scannedAt;
    if (!wasMissing) {
      record.events.push({
        type: 'missing',
        detectedAt: scannedAt,
        fromRelativePath: record.currentRelativePath,
        toRelativePath: null,
        revisionId: record.currentRevisionId
      });
      changes.push({
        mediaId: record.mediaId,
        change: 'missing',
        previousRelativePath: record.currentRelativePath,
        currentRelativePath: null
      });
    }
  }

  registry.updatedAt = scannedAt;
  registry.sourceBase = sourceBase;
  registry.records.sort((a, b) => a.mediaId.localeCompare(b.mediaId));
  validateRegistry(registry);
  const summary = {
    scannedAt,
    mode,
    filesDiscovered: discovery.files.length,
    ignoredFiles: discovery.ignored.length,
    hashedFiles,
    inspectedFiles,
    original: registry.records.filter(({ status }) => status === 'original').length,
    edited: registry.records.filter(({ status }) => status === 'edited').length,
    new: registry.records.filter(({ status }) => status === 'new').length,
    missing: registry.records.filter(({ status }) => status === 'missing').length,
    conflicts: conflicts.length,
    changes: changes.length,
    editedThisScan: changes.filter(({ change }) => change === 'edited').length,
    movedThisScan: changes.filter(({ change }) => change === 'moved').length,
    restoredThisScan: changes.filter(({ change }) => change === 'restored').length,
    newThisScan: changes.filter(({ change }) => change === 'new').length,
    missingThisScan: changes.filter(({ change }) => change === 'missing').length,
    tagTrackingSupported: process.platform === 'darwin',
    tagScannedFiles,
    tagReadErrors,
    taggedFiles: registry.records.filter(({ status, finderTags }) => status !== 'missing' && finderTags.length > 0).length,
    selectedForEdit: registry.records.filter(({ status, workflowStatus: state }) => status !== 'missing' && state === 'selected-for-edit').length,
    tagEvents: tagChanges.length,
    tagsAddedThisScan: tagChanges.filter(({ change }) => change === 'tag-added').length,
    tagsRemovedThisScan: tagChanges.filter(({ change }) => change === 'tag-removed').length
  };
  return { registry, summary, changes, tagChanges, conflicts, ignored: discovery.ignored };
}

export async function writeRegistryOutputs({ registryPath, outputDirectory, result }) {
  await mkdir(outputDirectory, { recursive: true });
  await atomicJson(registryPath, result.registry);
  await atomicJson(join(outputDirectory, 'scan.json'), {
    summary: result.summary,
    changes: result.changes,
    tagChanges: result.tagChanges,
    conflicts: result.conflicts,
    ignored: result.ignored
  });

  const activeRecords = result.registry.records
    .filter(({ status }) => status !== 'missing')
    .sort((a, b) => a.captureTimeUtc.localeCompare(b.captureTimeUtc)
      || a.sourceGroup.localeCompare(b.sourceGroup)
      || (a.fileSequence ?? Number.MAX_SAFE_INTEGER) - (b.fileSequence ?? Number.MAX_SAFE_INTEGER)
      || a.mediaId.localeCompare(b.mediaId));
  const timeline = activeRecords.map((record, index) => {
    const revision = currentRevision(record);
    return {
      timelineOrder: index + 1,
      captureTimeDublin: record.captureTimeDublin,
      captureTimeUtc: record.captureTimeUtc,
      mediaId: record.mediaId,
      status: record.status,
      workflowStatus: record.workflowStatus,
      finderTags: record.finderTags.map(({ name }) => name).join('|'),
      sourceGroup: record.sourceGroup,
      fileNumber: record.fileNumber,
      relativePath: record.currentRelativePath,
      revisionId: revision.revisionId,
      sha256: revision.sha256,
      orientation: revision.orientation,
      durationSeconds: revision.durationSeconds
    };
  });
  const timelineColumns = [
    'timelineOrder', 'captureTimeDublin', 'captureTimeUtc', 'mediaId', 'status', 'workflowStatus', 'finderTags',
    'sourceGroup', 'fileNumber', 'relativePath', 'revisionId', 'sha256', 'orientation', 'durationSeconds'
  ];
  await writeFile(join(outputDirectory, 'timeline-current.csv'), csv(timelineColumns, timeline));

  const tagRows = activeRecords.flatMap((record) => record.finderTags.map((tag) => ({
    captureTimeDublin: record.captureTimeDublin,
    mediaId: record.mediaId,
    workflowStatus: record.workflowStatus,
    sourceGroup: record.sourceGroup,
    fileNumber: record.fileNumber,
    relativePath: record.currentRelativePath,
    tagName: tag.name,
    tagColor: tag.color,
    tagColorCode: tag.colorCode,
    finderTagsScannedAt: record.finderTagsScannedAt
  })));
  await writeFile(join(outputDirectory, 'tags-current.csv'), csv(
    ['captureTimeDublin', 'mediaId', 'workflowStatus', 'sourceGroup', 'fileNumber', 'relativePath', 'tagName', 'tagColor', 'tagColorCode', 'finderTagsScannedAt'],
    tagRows
  ));

  const selectionRows = activeRecords
    .filter(({ workflowStatus: state }) => state === 'selected-for-edit')
    .map((record, index) => {
      const revision = currentRevision(record);
      const captureDate = record.captureTimeDublin.slice(0, 10);
      const day = FESTIVAL_DAYS[captureDate] || { festivalDay: 'outside-event', dayLabel: 'Вне фестиваля' };
      return {
        queueOrder: index + 1,
        festivalDay: day.festivalDay,
        dayLabel: day.dayLabel,
        captureDate,
        captureTimeDublin: record.captureTimeDublin,
        mediaId: record.mediaId,
        sourceGroup: record.sourceGroup,
        fileNumber: record.fileNumber,
        relativePath: record.currentRelativePath,
        type: record.type,
        durationSeconds: revision.durationSeconds,
        orientation: revision.orientation,
        currentRevisionId: revision.revisionId,
        finderTags: record.finderTags.map(({ name }) => name).join('|')
      };
    });
  await writeFile(join(outputDirectory, 'selection-queue.csv'), csv(
    ['queueOrder', 'festivalDay', 'dayLabel', 'captureDate', 'captureTimeDublin', 'mediaId', 'sourceGroup', 'fileNumber', 'relativePath', 'type', 'durationSeconds', 'orientation', 'currentRevisionId', 'finderTags'],
    selectionRows
  ));

  const changeRows = result.changes.map((change) => {
    const record = result.registry.records.find(({ mediaId }) => mediaId === change.mediaId);
    const original = record.revisions[0];
    const current = currentRevision(record);
    return {
      scannedAt: result.summary.scannedAt,
      mediaId: record.mediaId,
      change: change.change,
      status: record.status,
      sourceGroup: record.sourceGroup,
      fileNumber: record.fileNumber,
      captureTimeDublin: record.captureTimeDublin,
      previousRelativePath: change.previousRelativePath,
      currentRelativePath: change.currentRelativePath,
      originalSha256: original.sha256,
      currentSha256: current.sha256,
      originalDurationSeconds: original.durationSeconds,
      currentDurationSeconds: current.durationSeconds,
      originalBytes: original.bytes,
      currentBytes: current.bytes
    };
  });
  const changeColumns = [
    'scannedAt', 'mediaId', 'change', 'status', 'sourceGroup', 'fileNumber', 'captureTimeDublin',
    'previousRelativePath', 'currentRelativePath', 'originalSha256', 'currentSha256',
    'originalDurationSeconds', 'currentDurationSeconds', 'originalBytes', 'currentBytes'
  ];
  await writeFile(join(outputDirectory, 'changes.csv'), csv(changeColumns, changeRows));
  await writeFile(join(outputDirectory, 'conflicts.csv'), csv(
    ['type', 'relativePath', 'sourceGroup', 'fileNumber', 'candidateMediaIds', 'message'],
    result.conflicts
  ));
  const historyRows = result.registry.records.flatMap((record) => record.events.map((event) => ({
    detectedAt: event.detectedAt,
    mediaId: record.mediaId,
    type: event.type,
    sourceGroup: record.sourceGroup,
    fileNumber: record.fileNumber,
    captureTimeDublin: record.captureTimeDublin,
    fromRelativePath: event.fromRelativePath,
    toRelativePath: event.toRelativePath,
    revisionId: event.revisionId,
    tagName: event.tagName,
    tagColor: event.tagColor,
    tagColorCode: event.tagColorCode
  }))).sort((a, b) => a.detectedAt.localeCompare(b.detectedAt) || a.mediaId.localeCompare(b.mediaId));
  await writeFile(join(outputDirectory, 'history.csv'), csv(
    ['detectedAt', 'mediaId', 'type', 'sourceGroup', 'fileNumber', 'captureTimeDublin', 'fromRelativePath', 'toRelativePath', 'revisionId', 'tagName', 'tagColor', 'tagColorCode'],
    historyRows
  ));

  const summary = result.summary;
  const selectedByDay = new Map();
  for (const row of selectionRows) {
    const key = `${row.dayLabel} — ${row.captureDate}`;
    selectedByDay.set(key, (selectedByDay.get(key) || 0) + 1);
  }
  const selectedBreakdown = selectedByDay.size
    ? [...selectedByDay].map(([label, count]) => `  - ${label}: ${count}`).join('\n')
    : '  - Пока ничего не отмечено';
  const report = `# Синхронизация исходных медиа Horizon\n\n` +
    `Проверено: ${summary.scannedAt}\n\n` +
    `Режим: **${summary.mode}**\n\n` +
    `- Найдено файлов: ${summary.filesDiscovered}\n` +
    `- Рассчитано новых хешей: ${summary.hashedFiles}\n` +
    `- Оригинальных: ${summary.original}\n` +
    `- Отредактированных: ${summary.edited}\n` +
    `- Новых: ${summary.new}\n` +
    `- Отсутствующих: ${summary.missing}\n` +
    `- Конфликтов: ${summary.conflicts}\n` +
    `- Изменений в этом сканировании: ${summary.changes}\n` +
    `  - монтажных редакций: ${summary.editedThisScan}\n` +
    `  - перемещений: ${summary.movedThisScan}\n` +
    `  - восстановлений прежней редакции: ${summary.restoredThisScan}\n` +
    `  - новых файлов: ${summary.newThisScan}\n` +
    `  - пропавших файлов: ${summary.missingThisScan}\n` +
    `- Finder-теги прочитаны: ${summary.tagScannedFiles} файлов\n` +
    `- Ошибок чтения Finder-тегов: ${summary.tagReadErrors}\n` +
    `- Файлов с тегами: ${summary.taggedFiles}\n` +
    `- В очереди «В работу»: ${summary.selectedForEdit}\n` +
    `- Добавлено тегов в этом сканировании: ${summary.tagsAddedThisScan}\n` +
    `- Снято тегов в этом сканировании: ${summary.tagsRemovedThisScan}\n` +
    `- Очередь «В работу» по дням:\n${selectedBreakdown}\n` +
    `- Проигнорировано служебных/неподдерживаемых файлов: ${summary.ignoredFiles}\n\n` +
    `Сортировка timeline использует неизменяемую исходную дату съёмки в Europe/Dublin. ` +
    `Дата пересохранения контейнера не заменяет дату съёмки. Лиловый Finder-тег означает «В работу».\n`;
  await writeFile(join(outputDirectory, 'REPORT-RU.md'), report);
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function readOptionalJson(path) {
  return readFile(path, 'utf8').then(
    (contents) => JSON.parse(contents),
    (error) => error.code === 'ENOENT' ? null : Promise.reject(error)
  );
}
