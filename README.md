# Horizon Backstage

Production-ready static media archive for Horizon Festival Ballybunion 2026.

## What is included

- Data-driven responsive gallery built only from the approved media folder
- Chronological capture-time ordering, file-number search, day/type filters and shareable URL state
- Optimized WebP previews, share-ready JPEG files and H.264 MP4 films
- Ballybunion guide, privacy and photo-usage pages
- Metadata, Open Graph, JSON-LD, sitemap and robots rules
- Privacy-safe data-layer measurement events
- Real integration and Chromium UI tests without mocked application logic
- GitHub Actions deployment gated by release, SEO, media and browser checks

## Commands

```sh
npm test
npm run verify
npm run test:ui
npm run check
npm run media:build -- "/absolute/path/to/horiz foto video phone edit"
npm run media:sync -- --source "/absolute/path/to/source-root" --baseline "/absolute/path/to/baseline/manifest.json" --registry ".private/media-registry/registry.json" --output ".private/media-registry/latest" --mode quick
```

The media build requires one explicit absolute source path. It reads that directory without modifying camera originals, builds into a staging directory and replaces the active release only after curation and metadata validation succeeds. Generated previews are capped at 1600 px; share-ready JPEGs are capped at 2400 px. Videos are H.264/AAC MP4 with `faststart` and separate WebP posters.

Public titles and deliberate capture-time corrections live in `assets/data/gallery-curation.json`. The release JSON contains only information needed by visitors. Original filenames and SHA-256 provenance are written to the ignored `.private/` directory and must remain outside the public repository.

## Source-media registry

The registry keeps camera identity separate from file contents. A stable ID such as `CANON-0004D117` remains unchanged after trimming; each distinct SHA-256 becomes a revision of that ID. Capture order always uses the original Europe/Dublin timestamp recorded in the baseline manifest, while rewritten container timestamps are retained only as revision metadata.

`media:sync` never writes to the source folder. Quick mode hashes only new, moved or metadata-changed files. Full mode hashes every current file and is intended for final verification. The output directory contains:

- `timeline-current.csv` — current files in immutable capture-time order;
- `changes.csv` — changes detected by the latest scan;
- `tags-current.csv` — every current Finder tag linked to the stable media ID;
- `selection-queue.csv` — purple-tagged files queued as `selected-for-edit`, ordered by festival day and capture time;
- `history.csv` — persistent edit, move, restore, missing-file and tag history;
- `conflicts.csv` — ambiguous camera numbers requiring review;
- `REPORT-RU.md` and `scan.json` — human and machine-readable summaries.

On macOS, every scan reads Finder tags directly from `com.apple.metadata:_kMDItemUserTags`; it does not depend on Spotlight indexing. A purple tag means “selected for edit”. Multiple tags are retained, and adding or removing a tag does not create a media revision. AppleDouble `._*` files and `.DS_Store` are ignored as media, while macOS can still use their extended metadata on external filesystems. The registry preserves identity and metadata, not deleted video content; camera originals still require a separate backup.

## Deployment

Pushes to `main` run the complete test suite and build a minimal `dist/` artifact containing only public site files. GitHub Pages deploys that artifact after every check passes. Commercial proposals, source audits, tests and build tools are not included in the published artifact. The canonical URL is:

`https://kinopoint.github.io/horizon-backstage/`

## Rollback

Identify the last known-good commit, create a normal revert commit, run `npm run check`, and push it to `main`. The tested artifact from the reverted state becomes the next deployment. GitHub Pages deployment history remains the audit trail; no history rewrite is required.

## Analytics

See [`docs/tracking-plan.md`](docs/tracking-plan.md). No third-party marketing analytics is enabled until an approved ID and consent implementation are available. The Cloudflare Worker in `worker/popularity.js` is implemented and tested but remains disabled until its permanent endpoint and privacy terms are approved.
