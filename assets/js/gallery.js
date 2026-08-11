import { track, showToast } from './site.js';

const galleryElement = document.querySelector('[data-gallery]');
const dayFilterButtons = [...document.querySelectorAll('[data-day-filter]')];
const typeFilterButtons = [...document.querySelectorAll('[data-type-filter]')];
const sortButtons = [...document.querySelectorAll('[data-sort]')];
const popularityControl = document.querySelector('[data-popularity-control]');
const queryInput = document.querySelector('[data-gallery-query]');
const queryClear = document.querySelector('[data-search-clear]');
const clearFilters = document.querySelector('[data-clear-filters]');
const dialog = document.querySelector('[data-dialog]');
const dialogStage = dialog.querySelector('.dialog-stage');
const dialogMedia = document.querySelector('[data-dialog-media]');
const dialogTitle = document.querySelector('[data-dialog-title]');
const dialogType = document.querySelector('[data-dialog-type]');
const dialogPosition = document.querySelector('[data-dialog-position]');
const dialogPrevious = document.querySelector('[data-dialog-previous]');
const dialogNext = document.querySelector('[data-dialog-next]');
const shareDialog = document.querySelector('[data-share-dialog]');
const shareTitle = document.querySelector('[data-share-title]');
const shareStatus = document.querySelector('[data-share-status]');
const shareProgress = document.querySelector('[data-share-progress]');
const shareProgressBar = shareProgress.querySelector('span');
const shareFileButtons = [...shareDialog.querySelectorAll('[data-share-file]')];
const dialogShareCount = document.querySelector('[data-dialog-share-count]');
const configuredPopularityApi = document.querySelector('meta[name="popularity-api"]')?.content.replace(/\/$/, '');
const popularityApi = /^(?:https:\/\/|http:\/(?:localhost|127\.0\.0\.1)(?::\d+)?$)/.test(configuredPopularityApi || '')
  ? configuredPopularityApi
  : null;
const dayOrder = ['setup', 'day-1', 'day-2', 'day-3'];
const validDays = new Set(['all', ...dayOrder]);
const validTypes = new Set(['all', 'photo', 'video']);
const validSorts = new Set(['chronological', 'popular']);
const hoverPreview = matchMedia('(hover: hover) and (pointer: fine)');

let media = [];
let activeDay = 'all';
let activeType = 'all';
let activeSort = 'chronological';
let activeQuery = '';
let activeItem = null;
let sharedItem = null;
let shareLocation = 'card';
let swipeStart = null;
let preparedFile = null;
let sharePreparationId = 0;
let sharePreparationController = null;
let popularityReady = false;
let volatileVisitorToken = null;
let dialogTrigger = null;
let searchTrackTimer = null;
const shareCounts = new Map();
const galleryResizeObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) sizeGridCard(target);
});
const previewVisibilityObserver = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) stopVideoPreview(target);
  }
}, { rootMargin: '80px' });

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;'
  })[character]);
}

function normalizeSearch(value) {
  return String(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

function searchableText(item) {
  return normalizeSearch([
    item.title, item.description, item.dayLabel, item.dayDate, item.festivalDay,
    item.type, item.orientation, item.fileNumber, item.id
  ].filter(Boolean).join(' '));
}

function itemMatchesQuery(item) {
  if (!activeQuery) return true;
  const terms = normalizeSearch(activeQuery).split(/\s+/).filter(Boolean);
  const haystack = searchableText(item);
  return terms.every((term) => haystack.includes(term));
}

function itemMarkup(item) {
  const ratio = `${item.width} / ${item.height}`;
  const title = escapeHtml(item.title);
  const alt = escapeHtml(item.alt);
  const day = escapeHtml(item.dayLabel);
  const date = escapeHtml(item.dayDate);
  const fileNumber = item.fileNumber ? ` · File ${escapeHtml(item.fileNumber)}` : '';
  const mediaPreview = item.type === 'video'
    ? `<video class="media-preview" data-preview-video data-src="${item.src}" poster="${item.poster}" muted loop playsinline preload="none" aria-hidden="true"></video>`
    : `<img src="${item.thumb}" srcset="${item.thumb} 800w, ${item.src} 1600w" sizes="(max-width: 340px) calc(100vw - 30px), (max-width: 760px) calc((100vw - 42px) / 2), (max-width: 1050px) calc((100vw - 84px) / 3), 25vw" width="${item.width}" height="${item.height}" alt="${alt}" loading="lazy" decoding="async">`;
  const duration = item.type === 'video' ? `<span class="media-duration">${Math.round(item.duration)} sec</span>` : '';
  const play = item.type === 'video' ? '<span class="play-mark" aria-hidden="true">▶</span>' : '';
  const count = shareCounts.get(item.id) || 0;
  const countHidden = popularityReady ? '' : ' hidden';
  return `
    <article class="media-card" data-type="${item.type}" data-day="${item.festivalDay}">
      <button class="media-open" type="button" style="--ratio:${ratio}" data-open="${item.id}" aria-label="Open ${alt}">
        ${mediaPreview}
        <span class="media-badges"><span class="media-badge">${day}</span><span class="media-badge media-kind">${item.type === 'video' ? 'Video' : 'Photo'}</span></span>
        ${play}${duration}
      </button>
      <div class="media-body">
        <div><p class="media-date">${date}${fileNumber}</p><h3>${title}</h3><p class="share-count" data-share-count="${item.id}" aria-label="${shareCountLabel(count)}"${countHidden}>↗ ${shareCountLabel(count)}</p></div>
        <div class="media-actions"><button class="button button-primary" type="button" data-share="${item.id}">Share this moment</button></div>
      </div>
    </article>`;
}

function chronologicalSort(a, b) {
  return dayOrder.indexOf(a.festivalDay) - dayOrder.indexOf(b.festivalDay)
    || a.capturedAt.localeCompare(b.capturedAt)
    || a.id.localeCompare(b.id);
}

function filteredMedia() {
  const filtered = media.filter((item) =>
    (activeDay === 'all' || item.festivalDay === activeDay)
    && (activeType === 'all' || item.type === activeType)
    && itemMatchesQuery(item)
  );
  return filtered.sort(activeSort === 'popular'
    ? (a, b) => (shareCounts.get(b.id) || 0) - (shareCounts.get(a.id) || 0)
      || b.capturedAt.localeCompare(a.capturedAt)
      || a.id.localeCompare(b.id)
    : chronologicalSort);
}

function groupMarkup(items) {
  if (activeSort === 'popular') {
    return `<section class="gallery-day" aria-labelledby="gallery-popular">
      <div class="gallery-day-heading"><h3 id="gallery-popular">Most shared moments</h3><span>Based on unique share hand-offs</span></div>
      <div class="gallery-grid">${items.map(itemMarkup).join('')}</div>
    </section>`;
  }
  if (activeDay === 'all') {
    const heading = activeQuery ? 'Search results' : 'Complete archive';
    return `<section class="gallery-day" aria-labelledby="gallery-complete">
      <div class="gallery-day-heading"><h3 id="gallery-complete">${heading}</h3><span>${items.length} ${items.length === 1 ? 'moment' : 'moments'} · chronological</span></div>
      <div class="gallery-grid">${items.map(itemMarkup).join('')}</div>
    </section>`;
  }
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.festivalDay)) groups.set(item.festivalDay, []);
    groups.get(item.festivalDay).push(item);
  }
  return dayOrder.filter((day) => groups.has(day)).map((day) => {
    const group = groups.get(day);
    const sample = group[0];
    const heading = day === 'setup' ? 'Before the gates opened' : `${sample.dayLabel} · ${sample.dayDate}`;
    return `<section class="gallery-day" aria-labelledby="gallery-${day}">
      <div class="gallery-day-heading"><h3 id="gallery-${day}">${escapeHtml(heading)}</h3><span>${group.length} ${group.length === 1 ? 'moment' : 'moments'}</span></div>
      <div class="gallery-grid">${group.map(itemMarkup).join('')}</div>
    </section>`;
  }).join('');
}

function updateFilterCounts() {
  for (const button of dayFilterButtons) {
    const day = button.dataset.dayFilter;
    const count = media.filter((item) =>
      (day === 'all' || item.festivalDay === day)
      && (activeType === 'all' || item.type === activeType)
      && itemMatchesQuery(item)
    ).length;
    button.querySelector('[data-filter-count]').textContent = String(count);
  }
  for (const button of typeFilterButtons) {
    const type = button.dataset.typeFilter;
    const count = media.filter((item) =>
      (type === 'all' || item.type === type)
      && (activeDay === 'all' || item.festivalDay === activeDay)
      && itemMatchesQuery(item)
    ).length;
    button.querySelector('[data-filter-count]').textContent = String(count);
  }
}

function updateControls() {
  for (const button of dayFilterButtons) {
    const active = button.dataset.dayFilter === activeDay;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  for (const button of typeFilterButtons) {
    const active = button.dataset.typeFilter === activeType;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  for (const button of sortButtons) {
    const active = button.dataset.sort === activeSort;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  queryInput.value = activeQuery;
  queryClear.hidden = !activeQuery;
  clearFilters.hidden = activeDay === 'all' && activeType === 'all' && activeSort === 'chronological' && !activeQuery;
}

function render() {
  galleryResizeObserver.disconnect();
  previewVisibilityObserver.disconnect();
  const filtered = filteredMedia();
  galleryElement.innerHTML = filtered.length
    ? groupMarkup(filtered)
    : `<div class="gallery-empty"><p class="eyebrow dark">No matches</p><h3>Try another word or clear the filters.</h3><p>The current archive contains ${media.length} moments across setup and three festival days.</p><button class="button button-primary" type="button" data-empty-clear>Show the complete archive</button></div>`;
  bindVideoPreviews();
  bindGridLayout();
  updateFilterCounts();
  updateControls();
  document.querySelector('[data-visible-count]').textContent = String(filtered.length);
  document.querySelector('[data-total-count]').textContent = String(media.length);
  galleryElement.setAttribute('aria-busy', 'false');
}

function sizeGridCard(card) {
  const grid = card.closest('.gallery-grid');
  if (!grid) return;
  const styles = getComputedStyle(grid);
  const rowHeight = Number.parseFloat(styles.gridAutoRows);
  const rowGap = Number.parseFloat(styles.rowGap);
  const height = card.getBoundingClientRect().height;
  card.style.gridRowEnd = `span ${Math.ceil((height + rowGap) / (rowHeight + rowGap))}`;
}

function bindGridLayout() {
  for (const card of galleryElement.querySelectorAll('.media-card')) {
    galleryResizeObserver.observe(card);
    sizeGridCard(card);
  }
}

function updateStateUrl() {
  const url = new URL(location.href);
  const values = { day: activeDay, type: activeType, sort: activeSort, q: activeQuery.trim() };
  const defaults = { day: 'all', type: 'all', sort: 'chronological', q: '' };
  for (const [key, value] of Object.entries(values)) {
    if (value === defaults[key]) url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

function readStateUrl() {
  const parameters = new URLSearchParams(location.search);
  const day = parameters.get('day');
  const type = parameters.get('type');
  const sort = parameters.get('sort');
  if (validDays.has(day)) activeDay = day;
  if (validTypes.has(type)) activeType = type;
  if (validSorts.has(sort)) activeSort = sort;
  activeQuery = parameters.get('q')?.trim().slice(0, 120) || '';
  if (activeSort === 'popular' && !popularityApi) activeSort = 'chronological';
}

function galleryItemUrl(item) {
  const url = new URL(location.href);
  url.hash = `media=${encodeURIComponent(item.id)}`;
  return url.href;
}

function shareUrl(item) {
  return new URL(item.sharePath, document.baseURI).href;
}

function shareCountLabel(count) {
  return `${count} share ${count === 1 ? 'click' : 'clicks'}`;
}

function visitorToken() {
  const key = 'horizon-share-visitor';
  if (volatileVisitorToken) return volatileVisitorToken;
  try {
    let token = localStorage.getItem(key);
    if (!/^[a-f0-9-]{20,80}$/i.test(token || '')) {
      token = createVisitorToken();
      localStorage.setItem(key, token);
    }
    return token;
  } catch {
    volatileVisitorToken = createVisitorToken();
    return volatileVisitorToken;
  }
}

function createVisitorToken() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function updateShareCount(itemId, count) {
  popularityReady = true;
  shareCounts.set(itemId, count);
  if (activeSort === 'popular') render();
  else {
    for (const element of document.querySelectorAll(`[data-share-count="${itemId}"]`)) {
      element.hidden = false;
      element.textContent = `↗ ${shareCountLabel(count)}`;
      element.setAttribute('aria-label', shareCountLabel(count));
    }
  }
  if (activeItem?.id === itemId) {
    dialogShareCount.hidden = false;
    dialogShareCount.textContent = shareCountLabel(count);
  }
}

async function loadShareCounts() {
  if (!popularityApi) return;
  const response = await fetch(`${popularityApi}/v1/share-counts`, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error(`Share counts request failed: ${response.status}`);
  const { counts } = await response.json();
  for (const [itemId, count] of Object.entries(counts)) {
    if (media.some((item) => item.id === itemId) && Number.isInteger(count) && count >= 0) shareCounts.set(itemId, count);
  }
  popularityReady = true;
  popularityControl.hidden = false;
  render();
}

async function recordShare(item, platform) {
  if (!popularityApi) return;
  const response = await fetch(`${popularityApi}/v1/share-events`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mediaId: item.id, platform, visitorToken: visitorToken() })
  });
  if (!response.ok) throw new Error(`Share count request failed: ${response.status}`);
  const result = await response.json();
  updateShareCount(result.mediaId, result.shareCount);
  track('share_count_recorded', {
    media_id: item.id, media_type: item.type, share_platform: platform, counted: result.counted
  });
}

async function copyText(value) {
  if (navigator.clipboard) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const field = document.createElement('textarea');
  field.value = value;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.append(field);
  field.select();
  document.execCommand('copy');
  field.remove();
}

function shareCaption(item, platform = 'native') {
  const mention = ['instagram', 'native'].includes(platform) ? '\n@horizonfestivalballyb' : '';
  return `${item.title}\nHorizon Festival 2026 · Ballybunion, County Kerry${mention}\n#HorizonFestival #HorizonFestival2026 #Ballybunion`;
}

function supportsFileShare(item) {
  if (!navigator.share || !navigator.canShare) return false;
  const type = item.type === 'video' ? 'video/mp4' : 'image/jpeg';
  const extension = item.type === 'video' ? 'mp4' : 'jpg';
  return navigator.canShare({ files: [new File([''], `horizon.${extension}`, { type })] });
}

function setShareProgress(percent) {
  if (percent === null) {
    shareProgress.hidden = true;
    shareProgressBar.style.width = '0%';
    return;
  }
  shareProgress.hidden = false;
  shareProgressBar.style.width = `${Math.max(2, Math.min(100, percent))}%`;
}

async function mediaFile(item, onProgress, signal) {
  const response = await fetch(item.shareSrc, { signal });
  if (!response.ok) throw new Error(`Media request failed: ${response.status}`);
  const total = Number(response.headers.get('content-length')) || 0;
  let blob;
  if (!response.body || !total) {
    blob = await response.blob();
    onProgress(null);
  } else {
    const reader = response.body.getReader();
    const chunks = [];
    let loaded = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(Math.round((loaded / total) * 100));
    }
    blob = new Blob(chunks, { type: response.headers.get('content-type') || undefined });
  }
  const extension = item.type === 'video' ? 'mp4' : 'jpg';
  return new File([blob], `horizon-festival-${item.id}.${extension}`, {
    type: blob.type || (item.type === 'video' ? 'video/mp4' : 'image/jpeg')
  });
}

async function nativeFileShare(item, platform) {
  if (!preparedFile || !navigator.share || !navigator.canShare?.({ files: [preparedFile] })) return false;
  const caption = shareCaption(item, platform);
  await copyText(`${caption}\n${shareUrl(item)}`);
  showToast(`Caption copied · choose ${platform === 'native' ? 'your app' : platform}`);
  await navigator.share({ files: [preparedFile], title: item.title, text: caption });
  return true;
}

async function nativeLinkShare(item) {
  if (!navigator.share) return false;
  await navigator.share({ title: item.title, text: shareCaption(item), url: shareUrl(item) });
  return true;
}

async function prepareShareFile(item, preparationId) {
  preparedFile = null;
  sharePreparationController?.abort();
  sharePreparationController = new AbortController();
  shareStatus.textContent = `Preparing the high-quality ${item.type} · copy is ready now`;
  setShareProgress(2);
  for (const button of shareFileButtons) button.disabled = true;
  track('share_file_preparation_started', { media_id: item.id, media_type: item.type });
  const file = await mediaFile(item, (percent) => {
    if (preparationId !== sharePreparationId) return;
    setShareProgress(percent);
    if (percent) shareStatus.textContent = `Preparing the high-quality ${item.type} · ${percent}%`;
  }, sharePreparationController.signal);
  if (preparationId !== sharePreparationId || sharedItem?.id !== item.id) return;
  preparedFile = file;
  setShareProgress(100);
  shareStatus.textContent = `${item.type === 'video' ? 'Video' : 'Photo'} ready · caption and festival tags will be copied`;
  for (const button of shareFileButtons) button.disabled = false;
  track('share_file_prepared', { media_id: item.id, media_type: item.type, file_size: file.size });
}

function openShare(item, locationName) {
  sharedItem = item;
  shareLocation = locationName;
  shareTitle.textContent = `${item.dayLabel} · ${item.title}`;
  if (!shareDialog.open) shareDialog.showModal();
  const preparationId = ++sharePreparationId;
  if (supportsFileShare(item)) {
    prepareShareFile(item, preparationId).catch((error) => {
      if (error.name === 'AbortError' || preparationId !== sharePreparationId || sharedItem?.id !== item.id) return;
      preparedFile = null;
      setShareProgress(null);
      shareStatus.textContent = 'File hand-off is unavailable · link and caption sharing are ready';
      for (const button of shareFileButtons) button.disabled = false;
      track('share_file_preparation_failed', { media_id: item.id, media_type: item.type });
    });
  } else {
    setShareProgress(null);
    shareStatus.textContent = 'Caption and link are ready · mobile devices can also pass the media file';
    for (const button of shareFileButtons) button.disabled = false;
  }
  track('share_menu_opened', { media_id: item.id, media_type: item.type, location: locationName });
}

async function desktopPlatformFallback(item, platform) {
  const captionAndLink = `${shareCaption(item, platform)}\n${shareUrl(item)}`;
  if (platform === 'facebook') {
    open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl(item))}`, '_blank', 'noopener,noreferrer');
  } else {
    open(platform === 'instagram' ? 'https://www.instagram.com/' : 'https://www.tiktok.com/upload', '_blank', 'noopener,noreferrer');
  }
  await copyText(captionAndLink);
  showToast('Caption and link copied');
}

async function shareToPlatform(platform) {
  if (!sharedItem) return;
  const item = sharedItem;
  track('share_platform_selected', {
    media_id: item.id, media_type: item.type, share_platform: platform, location: shareLocation
  });
  try {
    if (platform === 'copy') {
      await copyText(`${shareCaption(item)}\n${shareUrl(item)}`);
      showToast('Caption and link copied');
    } else if (platform === 'native') {
      const shared = await nativeFileShare(item, platform) || await nativeLinkShare(item);
      if (!shared) {
        await copyText(`${shareCaption(item)}\n${shareUrl(item)}`);
        showToast('Sharing unavailable · caption and link copied');
      }
    } else {
      const shared = await nativeFileShare(item, platform);
      if (!shared) await desktopPlatformFallback(item, platform);
    }
    track('media_shared', {
      media_id: item.id, media_type: item.type, share_platform: platform, location: shareLocation
    });
    shareDialog.close();
    recordShare(item, platform).catch(() => track('share_count_failed', {
      media_id: item.id, media_type: item.type, share_platform: platform
    }));
  } catch (error) {
    if (error.name === 'AbortError') {
      track('share_cancelled', {
        media_id: item.id, media_type: item.type, share_platform: platform, location: shareLocation
      });
      return;
    }
    showToast('Sharing could not be completed');
    track('share_failed', {
      media_id: item.id, media_type: item.type, share_platform: platform, location: shareLocation
    });
  }
}

function navigationMediaFor(item) {
  const filtered = filteredMedia();
  return filtered.some((candidate) => candidate.id === item.id) ? filtered : [...media].sort(chronologicalSort);
}

function openItem(item, trigger = null) {
  if (trigger) dialogTrigger = trigger;
  activeItem = item;
  const items = navigationMediaFor(item);
  const position = items.findIndex((candidate) => candidate.id === item.id);
  const fileNumber = item.fileNumber ? ` · File ${item.fileNumber}` : '';
  dialogTitle.textContent = item.title;
  dialogType.textContent = `${item.dayLabel} · ${item.dayDate}${fileNumber} · ${item.type === 'video' ? `${Math.round(item.duration)} sec film` : 'Photograph'}`;
  dialogPosition.textContent = `${position + 1} of ${items.length}`;
  dialogShareCount.hidden = !popularityReady;
  dialogShareCount.textContent = shareCountLabel(shareCounts.get(item.id) || 0);
  dialogMedia.innerHTML = item.type === 'video'
    ? `<video src="${item.src}" poster="${item.poster}" controls playsinline preload="metadata" aria-label="${escapeHtml(item.alt)}"></video>`
    : `<img src="${item.shareSrc}" width="${item.width}" height="${item.height}" alt="${escapeHtml(item.alt)}">`;
  const video = dialogMedia.querySelector('video');
  if (video) {
    video.addEventListener('play', () => track('video_started', { media_id: item.id, location: 'viewer' }), { once: true });
    video.addEventListener('ended', () => track('video_completed', { media_id: item.id, location: 'viewer' }), { once: true });
  }
  history.replaceState(null, '', galleryItemUrl(item));
  if (!dialog.open) dialog.showModal();
  track('media_opened', {
    media_id: item.id, media_type: item.type, media_title: item.title, festival_day: item.festivalDay
  });
}

function moveDialog(direction) {
  if (!activeItem) return;
  const items = navigationMediaFor(activeItem);
  const currentIndex = items.findIndex((item) => item.id === activeItem.id);
  openItem(items[(currentIndex + direction + items.length) % items.length]);
}

function openHashItem() {
  if (!location.hash.startsWith('#media=')) return;
  const id = new URLSearchParams(location.hash.slice(1)).get('media');
  const item = media.find((candidate) => candidate.id === id);
  if (item && item.id !== activeItem?.id) openItem(item);
}

function applyGalleryState({ syncUrl = true } = {}) {
  render();
  if (syncUrl) updateStateUrl();
}

function resetGallery() {
  activeDay = 'all';
  activeType = 'all';
  activeSort = 'chronological';
  activeQuery = '';
  applyGalleryState();
  queryInput.focus();
  track('gallery_reset', { source: 'clear_control' });
}

async function startVideoPreview(video) {
  if (!hoverPreview.matches || document.hidden) return;
  const card = video.closest('.media-card');
  if (!video.src) video.src = video.dataset.src;
  video.preload = 'auto';
  await video.play();
  card.classList.add('is-playing');
  track('video_preview_started', { media_id: card.querySelector('[data-open]').dataset.open });
}

function stopVideoPreview(video) {
  const card = video.closest('.media-card');
  video.pause();
  if (video.currentTime) video.currentTime = 0;
  card?.classList.remove('is-playing');
}

function stopAllVideoPreviews() {
  for (const video of galleryElement.querySelectorAll('[data-preview-video]')) stopVideoPreview(video);
}

function bindVideoPreviews() {
  for (const video of galleryElement.querySelectorAll('[data-preview-video]')) {
    const card = video.closest('.media-card');
    const start = () => startVideoPreview(video).catch(() => card.classList.remove('is-playing'));
    const stop = () => stopVideoPreview(video);
    if (hoverPreview.matches) {
      card.addEventListener('mouseenter', start);
      card.addEventListener('mouseleave', stop);
      card.addEventListener('focusin', start);
      card.addEventListener('focusout', (event) => { if (!card.contains(event.relatedTarget)) stop(); });
    }
    previewVisibilityObserver.observe(video);
  }
}

galleryElement.addEventListener('click', (event) => {
  const clearButton = event.target.closest('[data-empty-clear]');
  if (clearButton) resetGallery();
  const openButton = event.target.closest('[data-open]');
  if (openButton) {
    const item = media.find((candidate) => candidate.id === openButton.dataset.open);
    if (item) openItem(item, openButton);
  }
  const shareButton = event.target.closest('[data-share]');
  if (shareButton) {
    const item = media.find((candidate) => candidate.id === shareButton.dataset.share);
    if (item) openShare(item, 'card');
  }
});

dayFilterButtons.forEach((button) => button.addEventListener('click', () => {
  activeDay = button.dataset.dayFilter;
  applyGalleryState();
  track('gallery_filtered', { filter_dimension: 'festival_day', filter_name: activeDay });
}));

typeFilterButtons.forEach((button) => button.addEventListener('click', () => {
  activeType = button.dataset.typeFilter;
  applyGalleryState();
  track('gallery_filtered', { filter_dimension: 'media_type', filter_name: activeType });
}));

sortButtons.forEach((button) => button.addEventListener('click', () => {
  activeSort = button.dataset.sort;
  applyGalleryState();
  track('gallery_sorted', { sort_name: activeSort });
}));

queryInput.addEventListener('input', () => {
  activeQuery = queryInput.value.slice(0, 120);
  applyGalleryState();
  clearTimeout(searchTrackTimer);
  searchTrackTimer = setTimeout(() => track('gallery_searched', {
    query_length: activeQuery.trim().length,
    result_count: filteredMedia().length
  }), 500);
});
document.querySelector('[data-gallery-search]').addEventListener('submit', (event) => event.preventDefault());
queryClear.addEventListener('click', () => {
  activeQuery = '';
  applyGalleryState();
  queryInput.focus();
  track('gallery_search_cleared');
});
clearFilters.addEventListener('click', resetGallery);

document.querySelector('[data-dialog-close]').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
dialog.addEventListener('close', () => {
  dialogMedia.innerHTML = '';
  activeItem = null;
  if (location.hash.startsWith('#media=')) {
    const url = new URL(location.href);
    url.hash = '';
    history.replaceState(null, '', `${url.pathname}${url.search}`);
  }
  dialogTrigger?.focus({ preventScroll: true });
  dialogTrigger = null;
});
dialogPrevious.addEventListener('click', () => moveDialog(-1));
dialogNext.addEventListener('click', () => moveDialog(1));
dialogStage.addEventListener('pointerdown', (event) => { swipeStart = { x: event.clientX, y: event.clientY }; });
dialogStage.addEventListener('pointerup', (event) => {
  if (!swipeStart) return;
  const horizontal = event.clientX - swipeStart.x;
  const vertical = event.clientY - swipeStart.y;
  swipeStart = null;
  if (Math.abs(horizontal) > 55 && Math.abs(vertical) < 70) moveDialog(horizontal > 0 ? -1 : 1);
});
document.addEventListener('keydown', (event) => {
  if (!dialog.open || shareDialog.open) return;
  if (event.key === 'ArrowLeft') moveDialog(-1);
  if (event.key === 'ArrowRight') moveDialog(1);
});
addEventListener('hashchange', openHashItem);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopAllVideoPreviews();
    dialogMedia.querySelector('video')?.pause();
  }
});

document.querySelector('[data-dialog-share]').addEventListener('click', () => {
  if (activeItem) openShare(activeItem, 'dialog');
});
document.querySelector('[data-share-close]').addEventListener('click', () => shareDialog.close());
shareDialog.addEventListener('click', (event) => { if (event.target === shareDialog) shareDialog.close(); });
shareDialog.querySelectorAll('[data-share-platform]').forEach((button) => {
  button.addEventListener('click', () => shareToPlatform(button.dataset.sharePlatform));
});
shareDialog.addEventListener('close', () => {
  sharePreparationId += 1;
  sharePreparationController?.abort();
  sharePreparationController = null;
  sharedItem = null;
  preparedFile = null;
  setShareProgress(null);
});

async function initialize() {
  readStateUrl();
  const response = await fetch('assets/data/gallery.json');
  if (!response.ok) throw new Error(`Gallery request failed: ${response.status}`);
  media = await response.json();
  render();
  updateStateUrl();
  openHashItem();
  if (popularityApi) {
    loadShareCounts().catch(() => {
      popularityControl.hidden = true;
      track('share_counts_failed', { endpoint: 'initial_load' });
    });
  }
  track('gallery_loaded', {
    media_count: media.length,
    setup_count: media.filter((item) => item.festivalDay === 'setup').length,
    day_1_count: media.filter((item) => item.festivalDay === 'day-1').length,
    day_2_count: media.filter((item) => item.festivalDay === 'day-2').length,
    day_3_count: media.filter((item) => item.festivalDay === 'day-3').length
  });
}

initialize().catch((error) => {
  console.error(error);
  galleryElement.setAttribute('aria-busy', 'false');
  galleryElement.innerHTML = '<p class="gallery-loading">The gallery could not be loaded. Please refresh the page.</p>';
});
