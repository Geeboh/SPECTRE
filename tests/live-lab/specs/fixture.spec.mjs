import { test, expect } from '@playwright/test';

const origin = () => `http://127.0.0.1:${process.env.SPECTRE_LIVE_LAB_PORT}`;

test.beforeEach(async ({ page }) => page.goto(origin()));

test('renders stable responsive geometry and computed styles', async ({ page }) => {
  const target = page.getByTestId('design-target');
  await expect(target).toBeVisible();
  await expect(page.getByRole('heading', { name: 'LIMEN' })).toBeVisible();
  const desktop = await target.boundingBox();
  expect(desktop.width).toBeGreaterThan(500);
  expect(await target.evaluate(node => getComputedStyle(node).position)).toBe('relative');
  await expect(page).toHaveScreenshot('desktop.png', { animations: 'disabled' });

  await page.setViewportSize({ width: 800, height: 900 });
  await expect(page.getByTestId('viewport')).toHaveText('tablet');
  expect((await target.boundingBox()).width).toBeLessThan(desktop.width);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('viewport')).toHaveText('mobile');
  const mobile = await target.boundingBox();
  expect(mobile.width).toBeLessThan(desktop.width);
  expect(mobile.x).toBeGreaterThanOrEqual(0);
  await expect(page).toHaveScreenshot('mobile.png', { animations: 'disabled' });
});

test('supports repeated CSS edits, undo, redo, reset, and isolated candidate contexts', async ({ browser, page }) => {
  const target = page.getByTestId('design-target');
  const initial = await target.evaluate(node => ({
    width: getComputedStyle(node).width,
    color: getComputedStyle(node).color,
    opacity: getComputedStyle(node).opacity,
  }));
  const patches = [];
  for (let index = 0; index < 5; index += 1) {
    patches.push(await page.addStyleTag({ content: `[data-testid="design-target"] { width: ${600 - index * 20}px !important; opacity: ${1 - index * 0.1} !important; color: rgb(${20 + index}, 40, 60) !important; }` }));
    await expect(target).toHaveCSS('opacity', String(1 - index * 0.1));
  }
  await patches.pop().evaluate(node => node.remove());
  await expect(target).toHaveCSS('opacity', '0.7');
  const redo = await page.addStyleTag({ content: '[data-testid="design-target"] { opacity: 0.6 !important; }' });
  await expect(target).toHaveCSS('opacity', '0.6');
  await redo.evaluate(node => node.remove());
  for (const patch of patches) await patch.evaluate(node => node.remove());
  await expect(target).toHaveCSS('width', initial.width);
  await expect(target).toHaveCSS('color', initial.color);

  const candidate = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const candidatePage = await candidate.newPage();
    await candidatePage.goto(origin());
    await candidatePage.addStyleTag({ content: '[data-testid="design-target"] { opacity: 0.25 !important; }' });
    await expect(candidatePage.getByTestId('design-target')).toHaveCSS('opacity', '0.25');
    expect(await target.evaluate(node => getComputedStyle(node).opacity)).toBe(initial.opacity);
  } finally {
    await candidate.close();
  }
});

test('supports keyboard access, reduced motion, page errors, and HTTP error states', async ({ browser, page }) => {
  const target = page.getByTestId('design-target');
  await target.focus();
  await expect(target).toBeFocused();
  const reduced = await browser.newContext({ reducedMotion: 'reduce' });
  try {
    const reducedPage = await reduced.newPage();
    await reducedPage.goto(origin());
    expect(await reducedPage.getByTestId('design-target').evaluate(node => getComputedStyle(node).animationDuration)).toBe('1e-05s');
    const response = await reducedPage.goto(`${origin()}/error`);
    expect(response.status()).toBe(500);
    await expect(reducedPage.getByText('Intentional fixture error')).toBeVisible();
  } finally {
    await reduced.close();
  }
});
