import { test, expect } from '@playwright/test';

test('search, filters and URL state expose the complete archive', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.media-card')).toHaveCount(36);
  await expect(page.locator('.gallery-day-heading').first()).toContainText('Complete archive');

  await page.locator('[data-day-filter="day-1"]').click();
  await expect(page).toHaveURL(/day=day-1/);
  await expect(page.locator('.media-card')).toHaveCount(2);
  await expect(page.locator('[data-visible-count]')).toHaveText('2');

  await page.locator('[data-clear-filters]').click();
  await page.locator('[data-gallery-query]').fill('0550');
  await expect(page).toHaveURL(/q=0550/);
  await expect(page.locator('.media-card')).toHaveCount(1);
  await expect(page.locator('.media-card h3')).toHaveText('Bingo Loco takes the front row');

  await page.reload();
  await expect(page.locator('[data-gallery-query]')).toHaveValue('0550');
  await expect(page.locator('.media-card')).toHaveCount(1);
  await page.locator('[data-search-clear]').click();
  await expect(page.locator('.media-card')).toHaveCount(36);
});

test('viewer restores focus and the share dialog explains the secure hand-off', async ({ page }) => {
  await page.goto('/?type=photo');
  const firstCard = page.locator('.media-card').first();
  const opener = firstCard.locator('[data-open]');
  await opener.click();
  const dialog = page.locator('[data-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-dialog-media] img')).toBeVisible();
  const firstTitle = await dialog.locator('[data-dialog-title]').textContent();
  await dialog.locator('[data-dialog-next]').click();
  await expect(dialog.locator('[data-dialog-title]')).not.toHaveText(firstTitle);
  await dialog.locator('[data-dialog-close]').click();
  await expect(opener).toBeFocused();

  await firstCard.locator('[data-share]').click();
  const shareDialog = page.locator('[data-share-dialog]');
  await expect(shareDialog).toBeVisible();
  await expect(shareDialog.locator('[data-share-platform="copy"]')).toBeEnabled();
  await expect(shareDialog.locator('.share-help')).toContainText('cannot publish directly');
  await shareDialog.locator('[data-share-close]').click();
});

test('desktop video preview loads on demand and stops after hover', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith('desktop'), 'desktop-only hover check');
  await page.goto('/?type=video');
  const card = page.locator('.media-card').first();
  const video = card.locator('[data-preview-video]');
  await expect(video).not.toHaveAttribute('src', /.+/);
  await card.hover();
  await expect(card).toHaveClass(/is-playing/, { timeout: 10_000 });
  await expect.poll(() => video.evaluate((element) => !element.paused)).toBe(true);
  await page.locator('#gallery-title').hover();
  await expect(card).not.toHaveClass(/is-playing/);
  await expect.poll(() => video.evaluate((element) => element.paused)).toBe(true);
});

test('mobile gallery uses two columns and the viewer fits the viewport', async ({ page }, testInfo) => {
  test.skip(!testInfo.project.name.startsWith('mobile'), 'mobile-only geometry check');
  await page.goto('/?type=photo&q=055');
  await expect(page.locator('.media-card')).toHaveCount(2);
  const first = await page.locator('.media-card').nth(0).boundingBox();
  const second = await page.locator('.media-card').nth(1).boundingBox();
  expect(Math.abs(first.y - second.y)).toBeLessThan(2);
  expect(second.x).toBeGreaterThan(first.x + first.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));

  await page.locator('.media-card').first().locator('[data-open]').click();
  const viewerBox = await page.locator('[data-dialog]').boundingBox();
  const stageBox = await page.locator('.dialog-stage').boundingBox();
  expect(viewerBox.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth));
  expect(viewerBox.height).toBeLessThanOrEqual(await page.evaluate(() => innerHeight));
  expect(stageBox.height).toBeGreaterThan(viewerBox.height * 0.75);
});
