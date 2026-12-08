import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { BrowserSessionManager } from '../src/browser-session.mjs';

async function fixtureServer() {
  let clickCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/controls') {
      const extras = Array.from({ length: 70 }, (_, index) => `<button>Extra ${index}</button>`).join('');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<title>SPECTRE control fixture</title><button>Repeat</button><button>Repeat</button><button aria-label="Click target" onclick="location.href='/clicked'">Click target</button><button hidden aria-label="Hidden control"></button><button disabled>Disabled control</button><input type="checkbox" aria-label="Subscribe"><a href="/next">Continue</a><iframe title="frame" srcdoc="<button>Frame only</button>"></iframe><button aria-label="${'N'.repeat(300)}"></button>${extras}`);
      return;
    }
    if (req.url === '/clicked') {
      clickCount++;
      res.end('<title>Click complete</title>');
      return;
    }
    if (req.url === '/api/data') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ready":true}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': ['session_id=secret-value; HttpOnly; SameSite=Lax'] });
    res.end('<title>SPECTRE browser fixture</title><style>main{display:block;color:rgb(255, 0, 0);width:100px;height:20px}</style><script>localStorage.setItem("token","secret-value");console.error("page text is untrusted")</script><img src="/api/data"><main>ready</main>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/`;
  return { server, url, origin: new URL(url).origin, get clickCount() { return clickCount; } };
}

test('M2 browser session discovers bounded main-frame controls', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  let session;
  try {
    session = await manager.open({ engine: 'chromium', url: `${fixture.url}controls`, allowedOrigins: [fixture.origin] });
    const discovery = await manager.discoverControls(session.session_id);
    assert.equal(discovery.controls.length, 64);
    assert.equal(discovery.truncated, true);
    assert.equal(discovery.page.title, 'SPECTRE control fixture');
    assert.ok(discovery.controls.every(control => control.accessible_name.length <= 256));

    const repeats = discovery.controls.filter(control => control.kind === 'button' && control.accessible_name === 'Repeat');
    assert.equal(repeats.length, 2);
    assert.notEqual(repeats[0].control_ref, repeats[1].control_ref);
    const hidden = discovery.controls.find(control => !control.visible);
    assert.ok(hidden);
    assert.equal(hidden.accessible_name, 'Hidden control');
    assert.equal(hidden.enabled, true);
    assert.equal(hidden.disabled, false);
    const disabled = discovery.controls.find(control => control.accessible_name === 'Disabled control');
    assert.equal(disabled.visible, true);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.disabled, true);
    assert.equal(discovery.controls.find(control => control.accessible_name === 'Subscribe')?.kind, 'checkbox');
    assert.equal(discovery.controls.find(control => control.accessible_name === 'Continue')?.kind, 'link');
    assert.equal(discovery.controls.some(control => control.accessible_name === 'Frame only'), false);
    assert.equal(discovery.controls.find(control => control.accessible_name.startsWith('N'.repeat(20)))?.accessible_name.length, 256);

    const json = JSON.stringify(discovery);
    assert.equal(json.includes('bs_'), false);
    assert.equal(json.includes('selector'), false);
    assert.equal(json.includes('script'), false);
    assert.ok(Buffer.byteLength(json) <= 64 * 1024);

    await assert.rejects(() => manager.discoverControls(session.session_id, { limit: 65 }), error => error.code === 'INVALID_INPUT');
    await manager.close(session.session_id);
    await assert.rejects(() => manager.discoverControls(session.session_id), error => error.code === 'SESSION_CLOSED');
  } finally {
    if (session) await manager.close(session.session_id).catch(() => {});
    await new Promise(resolve => fixture.server.close(resolve));
  }
});


test('M2 browser session clicks only a discovered element and consumes its references', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  let session;
  try {
    session = await manager.open({ url: `${fixture.url}controls`, allowedOrigins: [fixture.origin] });
    let discovery = await manager.discoverControls(session.session_id);
    const hidden = discovery.controls.find(control => !control.visible);
    await assert.rejects(() => manager.clickControl(session.session_id, hidden.control_ref), error => error.code === 'CONTROL_NOT_ACTIONABLE');

    discovery = await manager.discoverControls(session.session_id);
    const disabled = discovery.controls.find(control => control.disabled);
    await assert.rejects(() => manager.clickControl(session.session_id, disabled.control_ref), error => error.code === 'CONTROL_NOT_ACTIONABLE');

    discovery = await manager.discoverControls(session.session_id);
    const target = discovery.controls.find(control => control.accessible_name === 'Click target');
    const observation = await manager.clickControl(session.session_id, target.control_ref);
    assert.deepEqual(observation, { url: `${fixture.url}clicked`, origin: fixture.origin, title: 'Click complete' });
    assert.equal(fixture.clickCount, 1);
    await assert.rejects(() => manager.clickControl(session.session_id, target.control_ref), error => error.code === 'STALE_REFERENCE');
  } finally {
    if (session) await manager.close(session.session_id).catch(() => {});
    await new Promise(resolve => fixture.server.close(resolve));
  }
});
test('M2 browser session opens, inspects, and closes an allowlisted Chromium page', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    assert.match(session.session_id, /^bs_/);
    assert.equal(session.state, 'ready');
    assert.equal(session.engine, 'chromium');
    const inspection = await manager.inspect(session.session_id);
    assert.equal(inspection.url, fixture.url);
    assert.equal(inspection.title, 'SPECTRE browser fixture');
    assert.equal(Object.hasOwn(inspection, 'body'), false);
    const closed = await manager.close(session.session_id);
    assert.equal(closed.state, 'closed');
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session returns bounded DOM and console metadata', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const dom = await manager.inspect(session.session_id, 'dom');
    assert.equal(dom.body_text, 'ready');
    const consoleData = await manager.inspect(session.session_id, 'console');
    assert.ok(consoleData.messages.some(message => message.text.includes('page text is untrusted')));
    await assert.rejects(() => manager.inspect(session.session_id, 'unknown'), error => error.code === 'UNSUPPORTED_INSPECTION');
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session returns request and response metadata without bodies', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const network = await manager.inspect(session.session_id, 'network');
    assert.ok(network.events.some(event => event.kind === 'request' && event.url.endsWith('/api/data')));
    const response = network.events.find(event => event.kind === 'response' && event.url.endsWith('/api/data'));
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response, 'body'), false);
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session returns bounded accessibility metadata', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const accessibility = await manager.inspect(session.session_id, 'a11y');
    assert.match(accessibility.snapshot, /main/);
    assert.ok(accessibility.snapshot.length <= 4096);
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session rejects an origin outside the allowlist', async () => {
  const manager = new BrowserSessionManager();
  await assert.rejects(() => manager.open({ engine: 'chromium', url: 'http://127.0.0.1:1/', allowedOrigins: [] }), error => error.code === 'UNTRUSTED_ORIGIN');
});

test('M2 browser session returns bounded computed CSS and layout metadata', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const css = await manager.inspect(session.session_id, 'css', { selector: 'main' });
    assert.equal(css.computed.display, 'block');
    assert.equal(css.computed.color, 'rgb(255, 0, 0)');
    assert.equal(css.box.width, 100);
    assert.equal(css.box.height, 20);
    assert.equal(Object.hasOwn(css, 'html'), false);
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session returns storage metadata without values', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const storage = await manager.inspect(session.session_id, 'storage');
    assert.ok(storage.cookies.some(cookie => cookie.name === 'session_id'));
    assert.ok(storage.origins.some(origin => origin.keys.includes('token')));
    assert.equal(Object.hasOwn(storage.cookies[0], 'value'), false);
    assert.equal(Object.hasOwn(storage.origins[0], 'values'), false);
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session returns bounded navigation timing metadata', async () => {
  const fixture = await fixtureServer();
  const manager = new BrowserSessionManager();
  try {
    const session = await manager.open({ engine: 'chromium', url: fixture.url, allowedOrigins: [fixture.origin] });
    const performance = await manager.inspect(session.session_id, 'performance');
    assert.equal(performance.navigation.type, 'navigate');
    assert.ok(performance.navigation.duration_ms >= 0);
    assert.ok(performance.navigation.dom_content_loaded_ms >= 0);
    assert.equal(Object.hasOwn(performance, 'entries'), false);
    await manager.close(session.session_id);
  } finally {
    await fixture.server.close();
  }
});

test('M2 browser session rejects malformed and non-web URLs with typed input errors', async () => {
  const manager = new BrowserSessionManager();
  await assert.rejects(() => manager.open({ url: 'not a URL', allowedOrigins: [] }), error => error.code === 'INVALID_INPUT');
  await assert.rejects(() => manager.open({ url: 'file:///etc/passwd', allowedOrigins: ['null'] }), error => error.code === 'INVALID_INPUT');
  await assert.rejects(() => manager.open({
    url: 'http://example.com/',
    allowedOrigins: ['http://*.example.com', 'http://example.com'],
  }), error => error.code === 'INVALID_INPUT');
});
test('browser session rejects userinfo, private IP, and encoded IP navigation targets', async () => {
  const manager = new BrowserSessionManager();
  await assert.rejects(
    () => manager.open({ url: 'http://user:pass@127.0.0.1:1/', allowedOrigins: ['http://127.0.0.1:1'] }),
    error => error.code === 'UNTRUSTED_ORIGIN',
  );
  await assert.rejects(
    () => manager.open({ url: 'http://169.254.169.254/', allowedOrigins: [] }),
    error => error.code === 'UNTRUSTED_ORIGIN',
  );
  await assert.rejects(
    () => manager.open({ url: 'http://2130706433/', allowedOrigins: ['http://127.0.0.1'] }),
    error => error.code === 'UNTRUSTED_ORIGIN',
  );
});


test('M2 browser session rejects redirects outside the allowlist and closes Chromium', async () => {
  const destination = await fixtureServer();
  const redirect = http.createServer((_req, res) => {
    res.writeHead(302, { location: destination.url });
    res.end();
  });
  await new Promise(resolve => redirect.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${redirect.address().port}/`;
  const manager = new BrowserSessionManager();
  try {
    await assert.rejects(
      () => manager.open({ engine: 'chromium', url, allowedOrigins: [new URL(url).origin] }),
      error => error.code === 'UNTRUSTED_ORIGIN',
    );
    await manager.closeAll();
  } finally {
    await new Promise(resolve => redirect.close(resolve));
    await new Promise(resolve => destination.server.close(resolve));
  }
});
test('browser session closes and fails before inspecting an untrusted post-start navigation', async () => {
  const destination = http.createServer((_req, res) => res.end('<title>outside</title>'));
  await new Promise(resolve => destination.listen(0, '127.0.0.1', resolve));
  const destinationUrl = `http://127.0.0.1:${destination.address().port}/`;
  const source = http.createServer((_req, res) => res.end(`<script>setTimeout(() => location.href = '${destinationUrl}', 250)</script><title>inside</title>`));
  await new Promise(resolve => source.listen(0, '127.0.0.1', resolve));
  const sourceUrl = `http://127.0.0.1:${source.address().port}/`;
  const manager = new BrowserSessionManager();
  let session;
  try {
    session = await manager.open({ url: sourceUrl, allowedOrigins: [new URL(sourceUrl).origin] });
    await new Promise(resolve => setTimeout(resolve, 1000));
    await assert.rejects(() => manager.inspect(session.session_id), error => error.code === 'UNTRUSTED_ORIGIN');
    assert.equal((await manager.close(session.session_id)).state, 'closed');
    assert.equal((await manager.close(session.session_id)).state, 'closed');
  } finally {
    if (session) await manager.close(session.session_id).catch(() => {});
    await new Promise(resolve => source.close(resolve));
    await new Promise(resolve => destination.close(resolve));
  }
});
