import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard.mjs';
import { createDashboardCredential } from '../src/dashboard-auth.mjs';

test('M4 real Chromium dashboard serves login shell and enforces auth and roles', async () => {
  const dashboard = await startDashboard({ port: 0, credentials: [createDashboardCredential({ id: 'viewer', role: 'viewer', token: 'browser-viewer-token' }), createDashboardCredential({ id: 'admin', role: 'administrator', token: 'browser-admin-token' })] });
  let browser;
  try {
    assert.equal(dashboard.host, '127.0.0.1');
    browser = await chromium.launch({ headless: true });
    const unauthenticatedContext = await browser.newContext();
    const unauthenticatedPage = await unauthenticatedContext.newPage();
    const shell = await unauthenticatedPage.goto(`${dashboard.url}/`);
    assert.equal(shell.status(), 200);
    assert.match(await unauthenticatedPage.title(), /SPECTRE dashboard/);
    const denied = await unauthenticatedPage.goto(`${dashboard.url}/v1/health`);
    assert.equal(denied.status(), 401);
    await unauthenticatedContext.close();

    const viewerContext = await browser.newContext({ extraHTTPHeaders: { authorization: 'Bearer browser-viewer-token', 'x-spectre-role': 'administrator' } });
    const viewerPage = await viewerContext.newPage();
    const authenticatedShell = await viewerPage.goto(`${dashboard.url}/`);
    assert.equal(authenticatedShell.status(), 200);
    assert.match(await viewerPage.title(), /SPECTRE dashboard/);
    const health = await viewerPage.goto(`${dashboard.url}/v1/health`);
    assert.equal(health.status(), 200);
    assert.match(await health.text(), /"status":"ok"/);
    const viewerMe = await viewerPage.goto(`${dashboard.url}/v1/me`);
    assert.equal((await viewerMe.json()).role, 'viewer');
    const deniedAdmin = await viewerPage.goto(`${dashboard.url}/v1/admin`);
    assert.equal(deniedAdmin.status(), 403);
    await viewerContext.close();

    const adminContext = await browser.newContext({ extraHTTPHeaders: { authorization: 'Bearer browser-admin-token', 'x-spectre-role': 'viewer' } });
    const adminPage = await adminContext.newPage();
    const admin = await adminPage.goto(`${dashboard.url}/v1/admin`);
    assert.equal(admin.status(), 200);
    assert.equal((await admin.json()).role, 'administrator');
    await adminContext.close();
  } finally {
    await browser?.close();
    await dashboard.stop();
  }
});
