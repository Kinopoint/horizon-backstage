import { readFile, writeFile } from 'node:fs/promises';

const gallery = JSON.parse(await readFile('assets/data/gallery.json', 'utf8'));
const site = JSON.parse(await readFile('assets/data/site.json', 'utf8'));
const pages = ['index.html', 'around-ballybunion/index.html', 'privacy/index.html', 'photo-usage/index.html', '404.html'];

for (const page of pages) {
  let html = await readFile(page, 'utf8');
  html = html.replace(/styles\.css\?v=\d+/g, `styles.css?v=${site.cacheVersion}`);
  html = html.replace(/gallery\.js\?v=\d+/g, `gallery.js?v=${site.cacheVersion}`);
  html = html.replace(/Last updated \d{1,2} [A-Za-z]+ \d{4}/g, `Last updated ${site.lastModifiedLabel}`);
  html = html.replace(/Updated \d{1,2} [A-Za-z]+ \d{4}/g, `Updated ${site.lastModifiedLabel}`);
  html = html.replace(/"dateModified":"\d{4}-\d{2}-\d{2}"/g, `"dateModified":"${site.lastModified}"`);
  if (page === 'index.html') {
    html = html.replace(/"dateModified": "\d{4}-\d{2}-\d{2}"/, `"dateModified": "${site.lastModified}"`);
    html = html.replace(/"numberOfItems": \d+/, `"numberOfItems": ${gallery.length}`);
    html = html.replace(/"eventStatus": "https:\/\/schema\.org\/[^"]+"/, '"eventStatus": "https://schema.org/EventCompleted"');
  }
  await writeFile(page, html);
}

console.log(`Updated release metadata for ${pages.length} pages and ${gallery.length} media records`);
