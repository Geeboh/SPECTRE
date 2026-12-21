import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard.mjs';
import { createDashboardCredential } from '../src/dashboard-auth.mjs';

test('M4 dashboard UX navigates overview, drilldowns, settings, and live session metadata', async () => {
  const dashboard = await startDashboard({
    host: '127.0.0.1',
    port: 0,
    credentials: [createDashboardCredential({ id: 'admin', role: 'administrator', token: 'ux-token' })],
    settings: { theme: 'system', retention_days: 30, max_concurrent_jobs: 2 },
    sessions: () => [{ session_id: 's_ux', state: 'ready', browser_engine: 'chromium', url: 'http://127.0.0.1:3000/' }],
    runs: () => [{ job_id: 'j_ux', state: 'queued', revision: 0, result: null }],
    evidence: () => ({ evidence_id: 'ev_ux', kind: 'console', summary: 'bounded evidence' }),
  });
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(() => sessionStorage.setItem('spectre-role', 'administrator'));
    await page.goto(`${dashboard.url}/`);
    assert.equal(await page.locator('#login').isVisible(), true);
    assert.equal(await page.locator('#app').isVisible(), false);
    assert.equal(await page.locator('#role').count(), 0);
    await page.getByLabel('Token').fill('ux-token');
    await page.getByRole('button', { name: 'Connect' }).click();
    await assertEventually(page, () => page.getByRole('heading', { name: 'Overview' }).isVisible());
    assert.equal(await page.locator('#connection').textContent(), 'Connected as administrator');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('spectre-role')), null);

    await page.getByRole('button', { name: 'Sessions' }).click();
    await assertEventually(page, () => page.getByText('s_ux').isVisible());
    await page.getByText('s_ux').click();
    await assertEventually(page, () => page.getByRole('heading', { name: 'Live session metadata' }).isVisible());
    assert.match(await page.locator('#session-detail').textContent(), /127\.0\.0\.1/);

    await page.getByRole('button', { name: 'Runs & audits' }).click();
    await assertEventually(page, () => page.getByText('j_ux').isVisible());
    await page.getByText('j_ux').click();
    await assertEventually(page, () => page.getByRole('heading', { name: 'Run drilldown' }).isVisible());

    await page.getByRole('button', { name: 'Settings' }).click();
    await page.getByLabel('Retention days').fill('7');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await assertEventually(page, () => page.getByText(/Saved at/).isVisible());
    await context.close();
  } finally {
    try {
      await browser?.close();
    } finally {
      await dashboard.stop();
    }
  }
});
async function assertEventually(page, check) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('dashboard condition did not become true');
}
