#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  printf 'Usage: npm run media:build -- "/absolute/path/to/approved media folder"\n' >&2
  exit 1
fi

SOURCE_DIR="$1"
OUTPUT_ROOT="assets/media"
STAGING_ROOT="$(mktemp -d assets/media.staging.XXXXXX)"
FULL_DIR="$STAGING_ROOT/full"
WEB_DIR="$STAGING_ROOT/web"
THUMB_DIR="$STAGING_ROOT/thumb"
VIDEO_DIR="$STAGING_ROOT/video"
POSTER_DIR="$STAGING_ROOT/posters"
WORK_DIR="$(mktemp -d /tmp/horizon-media.XXXXXX)"
SOURCE_LIST="$WORK_DIR/sources.txt"
USED_STEMS="$WORK_DIR/stems.txt"
MANIFEST="$WORK_DIR/manifest.ndjson"
NEW_GALLERY="$WORK_DIR/gallery.json"
PRIVATE_MANIFEST="$WORK_DIR/source-manifest.json"
BACKUP_ROOT="assets/media.previous.$$"

cleanup() {
  rm -rf "$WORK_DIR"
  if [[ -d "$STAGING_ROOT" ]]; then rm -rf "$STAGING_ROOT"; fi
}
trap cleanup EXIT

if [[ ! -d "$SOURCE_DIR" ]]; then
  printf 'Approved media source directory does not exist: %s\n' "$SOURCE_DIR" >&2
  exit 1
fi
if [[ "$SOURCE_DIR" != /* ]]; then
  printf 'Use an absolute source-directory path so the release source is unambiguous.\n' >&2
  exit 1
fi
if [[ -e "$BACKUP_ROOT" ]]; then
  printf 'Refusing to overwrite existing media backup: %s\n' "$BACKUP_ROOT" >&2
  exit 1
fi
for dependency in qlmanage sips cwebp jpegtran ffmpeg ffprobe mdls shasum node; do
  if ! command -v "$dependency" >/dev/null 2>&1; then
    printf 'Required media tool is unavailable: %s\n' "$dependency" >&2
    exit 1
  fi
done

mkdir -p "$FULL_DIR" "$WEB_DIR" "$THUMB_DIR" "$VIDEO_DIR" "$POSTER_DIR"
: > "$SOURCE_LIST"
: > "$USED_STEMS"
: > "$MANIFEST"

slugify() {
  local stem="$1"
  local slug
  slug="$(printf '%s' "$stem" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+|-+$//g')"
  if [[ -z "$slug" ]]; then slug="untitled-frame"; fi
  printf '%s' "$slug"
}

add_still() {
  local file="$1"
  local stem slug
  stem="$(basename "${file%.*}")"
  slug="$(slugify "$stem")"
  if [[ "$slug" == "untitled-frame" || "$slug" == "tezza-2439" ]]; then return; fi
  case "$slug" in
    995edbaf-bcee-40a5-895a-868f6dfc3e72|b0794460-8ad2-4dd3-8b2c-9ec16d52dd3c|img-0506|img-0507) return ;;
  esac
  if grep -Fqx "$slug" "$USED_STEMS"; then return; fi
  printf '%s\n' "$slug" >> "$USED_STEMS"
  printf '%s|%s\n' "$slug" "$file" >> "$SOURCE_LIST"
}

capture_date() {
  mdls -raw -name kMDItemContentCreationDate "$1" | tr -d '\000'
}

while IFS= read -r -d '' file; do add_still "$file"; done < <(
  find "$SOURCE_DIR" -maxdepth 1 -type f \( -iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.heic' \) -print0 | sort -z
)
while IFS= read -r -d '' file; do add_still "$file"; done < <(
  find "$SOURCE_DIR" -maxdepth 1 -type f -iname '*.cr3' -print0 | sort -z
)

while IFS='|' read -r slug source; do
  full="$FULL_DIR/$slug.jpg"
  web="$WEB_DIR/$slug.webp"
  preview="$WORK_DIR/$slug-preview.jpg"
  thumb_preview="$WORK_DIR/$slug-thumb.jpg"
  thumb="$THUMB_DIR/$slug.webp"
  render_dir="$WORK_DIR/render-$slug"
  mkdir -p "$render_dir"
  qlmanage -t -s 2400 -o "$render_dir" "$source" >/dev/null 2>&1
  rendered="$(find "$render_dir" -type f -print -quit)"
  if [[ -z "$rendered" ]]; then
    printf 'Quick Look could not render %s\n' "$source" >&2
    exit 1
  fi
  sips -s format jpeg -s formatOptions 84 "$rendered" --out "$full" >/dev/null
  sips -Z 1600 "$full" --out "$preview" >/dev/null
  sips -Z 800 "$full" --out "$thumb_preview" >/dev/null
  cwebp -quiet -mt -q 78 -metadata none "$preview" -o "$web"
  cwebp -quiet -mt -q 74 -metadata none "$thumb_preview" -o "$thumb"
  jpegtran -copy none -optimize -outfile "$WORK_DIR/$slug-clean.jpg" "$full"
  mv "$WORK_DIR/$slug-clean.jpg" "$full"
  width="$(sips -g pixelWidth "$full" 2>/dev/null | awk '/pixelWidth/{print $2}')"
  height="$(sips -g pixelHeight "$full" 2>/dev/null | awk '/pixelHeight/{print $2}')"
  captured_at="$(capture_date "$source")"
  source_hash="$(shasum -a 256 "$source" | awk '{print $1}')"
  source_name="$(basename "$source")"
  printf '{"id":"%s","type":"photo","thumb":"assets/media/thumb/%s.webp?v=3","src":"assets/media/web/%s.webp?v=3","shareSrc":"assets/media/full/%s.jpg?v=3","width":%s,"height":%s,"capturedAtRaw":"%s","sourceName":"%s","sourceSha256":"%s"}\n' "$slug" "$slug" "$slug" "$slug" "$width" "$height" "$captured_at" "$source_name" "$source_hash" >> "$MANIFEST"
done < "$SOURCE_LIST"

while IFS= read -r -d '' source; do
  stem="$(basename "${source%.*}")"
  slug="$(slugify "$stem")"
  target="$VIDEO_DIR/$slug.mp4"
  poster="$POSTER_DIR/$slug.webp"
  ffmpeg -nostdin -y -v error -i "$source" -map 0:v:0 -map '0:a:0?' \
    -vf "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))':force_original_aspect_ratio=decrease" \
    -c:v libx264 -preset slow -crf 24 -pix_fmt yuv420p -profile:v high -level 4.1 \
    -c:a aac -b:a 128k -movflags +faststart "$target"
  ffmpeg -nostdin -y -v error -ss 00:00:02 -i "$target" -frames:v 1 \
    -vf "scale='if(gt(iw,ih),min(1600,iw),-2)':'if(gt(iw,ih),-2,min(1600,ih))':force_original_aspect_ratio=decrease" "$WORK_DIR/$slug-poster.jpg"
  cwebp -quiet -mt -q 80 -metadata none "$WORK_DIR/$slug-poster.jpg" -o "$poster"
  duration="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$target" | awk '{printf "%.1f", $1}')"
  dims="$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=s=x:p=0 "$target")"
  width="${dims%x*}"
  height="${dims#*x}"
  captured_at="$(capture_date "$source")"
  source_hash="$(shasum -a 256 "$source" | awk '{print $1}')"
  source_name="$(basename "$source")"
  printf '{"id":"%s","type":"video","src":"assets/media/video/%s.mp4?v=3","poster":"assets/media/posters/%s.webp?v=3","shareSrc":"assets/media/video/%s.mp4?v=3","width":%s,"height":%s,"duration":%s,"capturedAtRaw":"%s","sourceName":"%s","sourceSha256":"%s"}\n' "$slug" "$slug" "$slug" "$slug" "$width" "$height" "$duration" "$captured_at" "$source_name" "$source_hash" >> "$MANIFEST"
done < <(find "$SOURCE_DIR" -maxdepth 1 -type f \( -iname '*.mov' -o -iname '*.mp4' -o -iname '*.m4v' \) -print0 | sort -z)

node scripts/write-gallery-data.mjs "$MANIFEST" assets/data/gallery-curation.json "$NEW_GALLERY" "$PRIVATE_MANIFEST" .private/media-registry/registry.json

if [[ -d "$OUTPUT_ROOT" ]]; then mv "$OUTPUT_ROOT" "$BACKUP_ROOT"; fi
if ! mv "$STAGING_ROOT" "$OUTPUT_ROOT"; then
  if [[ -d "$BACKUP_ROOT" ]]; then mv "$BACKUP_ROOT" "$OUTPUT_ROOT"; fi
  exit 1
fi
if ! mv "$NEW_GALLERY" assets/data/gallery.json; then
  rm -rf "$OUTPUT_ROOT"
  if [[ -d "$BACKUP_ROOT" ]]; then mv "$BACKUP_ROOT" "$OUTPUT_ROOT"; fi
  exit 1
fi
mkdir -p .private
mv "$PRIVATE_MANIFEST" .private/release-source-manifest.json
if [[ -d "$BACKUP_ROOT" ]]; then rm -rf "$BACKUP_ROOT"; fi

printf 'Published optimized media from: %s\n' "$SOURCE_DIR"
du -sh "$OUTPUT_ROOT"
printf 'Run npm run check before committing or publishing the release.\n'
