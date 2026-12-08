import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard.mjs';

test('M4 real Chromium LAN surface serves login shell and enforces auth and roles', async () => {
  const dashboard = await startDashboard({ port: 0, token: 'browser-e2e-token' });
  const browser = await chromium.launch({ headless: true });
  try {
    const unauthenticatedContext = await browser.newContext();
    const unauthenticatedPage = await unauthenticatedContext.newPage();
    const shell = await unauthenticatedPage.goto(`${dashboard.url}/`);
    assert.equal(shell.status(), 200);
    assert.match(await unauthenticatedPage.title(), /SPECTRE dashboard/);
    const denied = await unauthenticatedPage.goto(`${dashboard.url}/v1/health`);
    assert.equal(denied.status(), 401);
    await unauthenticatedContext.close();

    const viewerContext = await browser.newContext({ extraHTTPHeaders: { authorization: 'Bearer browser-e2e-token', 'x-spectre-role': 'viewer' } });
    const viewerPage = await viewerContext.newPage();
    const authenticatedShell = await viewerPage.goto(`${dashboard.url}/`);
    assert.equal(authenticatedShell.status(), 200);
    assert.match(await viewerPage.title(), /SPECTRE dashboard/);
    const health = await viewerPage.goto(`${dashboard.url}/v1/health`);
    assert.equal(health.status(), 200);
    assert.match(await health.text(), /"status":"ok"/);
    const deniedAdmin = await viewerPage.goto(`${dashboard.url}/v1/admin`);
    assert.equal(deniedAdmin.status(), 403);
    await viewerContext.close();

    const adminContext = await browser.newContext({ extraHTTPHeaders: { authorization: 'Bearer browser-e2e-token', 'x-spectre-role': 'administrator' } });
    const adminPage = await adminContext.newPage();
    const admin = await adminPage.goto(`${dashboard.url}/v1/admin`);
    assert.equal(admin.status(), 200);
    await adminContext.close();
  } finally {
    await browser.close();
    await dashboard.stop();
  }
});
