import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { chromium, firefox, webkit } from 'playwright';

const BROWSERS = { chromium, firefox, webkit };
const MAX_TEXT = 4096;
const MAX_CONSOLE_MESSAGES = 64;
const MAX_NETWORK_EVENTS = 128;
const CLOSE_TIMEOUT_MS = 5000;
const OPEN_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 5000;
const MAX_CONTROL_COUNT = 64;
const CONTROL_SELECTOR = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="checkbox"], input[type="radio"], select, textarea, a[href]';
const LOOPBACK_HOSTNAMES = new Set(['localhost', 'localhost.']);
function rawHost(url) {
  const authority = url.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1];
  if (authority === undefined) return null;
  const hostPort = authority.slice(authority.lastIndexOf('@') + 1);
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    return end < 0 ? hostPort : hostPort.slice(0, end + 1);
  }
  const separator = hostPort.lastIndexOf(':');
  return separator > -1 && hostPort.indexOf(':') === separator ? hostPort.slice(0, separator) : hostPort;
}
function hasUserInfo(url) {
  return url.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1]?.includes('@') ?? false;
}

function ipv4Value(address) {
  return address.split('.').reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function ipv6Value(address) {
  const parts = address.toLowerCase().split('::');
  const parse = value => value ? value.split(':').flatMap(part => {
    if (!part.includes('.')) return [parseInt(part, 16)];
    const ipv4 = ipv4Value(part);
    return [Number(ipv4 >> 16n), Number(ipv4 & 0xffffn)];
  }) : [];
  const left = parse(parts[0]);
  const right = parse(parts[1]);
  const groups = parts.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
  return groups.reduce((value, part) => (value << 16n) | BigInt(part), 0n);
}

function restrictedAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Value(address);
    return (value >> 24n) === 0n ||
      (value >> 24n) === 127n ||
      (value >= 0x0a000000n && value <= 0x0affffffn) ||
      (value >= 0x64400000n && value <= 0x647fffffn) ||
      (value >= 0xac100000n && value <= 0xac1fffffn) ||
      (value >= 0xa9fe0000n && value <= 0xa9feffffn) ||
      (value >= 0xc0a80000n && value <= 0xc0a8ffffn) ||
      (value >> 28n) === 0xen ||
      (value >> 28n) === 0xfn;
  }
  if (family !== 6) return false;
  const value = ipv6Value(address);
  if (value === 0n || value === 1n || (value >> 120n) === 0xffn ||
      (value >> 121n) === 0x7en || (value >> 121n) === 0x7fn ||
      (value >> 118n) === 0x3fan) return true;
  if ((value >> 32n) === 0xffffn) {
    const mapped = value & 0xffffffffn;
    const ipv4 = [24n, 16n, 8n, 0n].map(shift => Number((mapped >> shift) & 0xffn)).join('.');
    return restrictedAddress(ipv4);
  }
  return false;
}

function loopbackHostname(hostname) {
  return LOOPBACK_HOSTNAMES.has(hostname.toLowerCase());
}

async function assertNavigationTarget(url, allowedOrigins) {
  let target;
  try {
    target = new URL(url);
  } catch {
    throw browserError('UNTRUSTED_ORIGIN', 'navigation target is not a valid URL');
  }
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || hasUserInfo(url)) {
    throw browserError('UNTRUSTED_ORIGIN', 'navigation target is not permitted');
  }
  if (!allowedOrigins.includes(target.origin)) {
    throw browserError('UNTRUSTED_ORIGIN', `origin ${target.origin} is not allowlisted`);
  }
  const host = target.hostname.toLowerCase();
  const ipHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const originalHost = rawHost(url)?.toLowerCase();
  if (originalHost && originalHost !== host && originalHost !== `[${ipHost}]`) {
    throw browserError('UNTRUSTED_ORIGIN', 'navigation target uses a malformed or encoded host');
  }
  if (isIP(ipHost)) {
    if (restrictedAddress(ipHost) && !allowedOrigins.includes(target.origin)) {
      throw browserError('UNTRUSTED_ORIGIN', `origin ${target.origin} is not allowlisted`);
    }
    return target;
  }
  let addresses;
  try {
    addresses = await dns.lookup(ipHost, { all: true, order: 'verbatim' });
  } catch {
    throw browserError('UNTRUSTED_ORIGIN', `hostname ${ipHost} could not be resolved`);
  }
  if (!addresses.length || (!loopbackHostname(ipHost) && addresses.some(({ address }) => restrictedAddress(address)))) {
    throw browserError('UNTRUSTED_ORIGIN', `hostname ${ipHost} resolves to a private address`);
  }
  return target;
}

function controlName(snapshot, fallback = '') {
  const match = snapshot.trimStart().match(/^(?:-\s*)?[^\s]+ "((?:[^"\\]|\\.)*)"/);
  if (!match) return fallback;
  try {
    return JSON.parse(`"${match[1]}"`);
  } catch {
    return match[1];
  }
}

function browserError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
async function closeResources(context, browser) {
  if (context) void Promise.resolve().then(() => context.close()).catch(() => {});
  if (!browser) return true;
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => browser.close()).then(() => true, () => false),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw browserError('REQUEST_ABORTED', 'browser session opening was canceled');
}

function copy(session) {
  return { ...session, allowed_origins: [...session.allowed_origins], capabilities: [...session.capabilities] };
}
export class BrowserSessionManager extends EventEmitter {
  #sessions = new Map();

  constructor() {
    super();
  }
  #clearControlRefs(item, dispose = true) {
    if (dispose) {
      for (const reference of item.controlRefs.values()) void reference.element.dispose().catch(() => {});
    }
    item.controlRefs.clear();
  }

  #fail(item, code = 'BROWSER_DISCONNECTED') {
    if (!['starting', 'ready'].includes(item.session.state)) return;
    this.#clearControlRefs(item);
    item.session = { ...item.session, state: 'failed', revision: item.session.revision + 1 };
    const { context, browser } = item;
    item.context = item.browser = item.page = null;
    item.failureClosePromise = closeResources(context, browser);
    this.emit('failed', item.session.session_id, code);
    return item.failureClosePromise;
  }

  async #assertAllowed(item) {
    if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) {
      throw browserError('SESSION_CLOSED', `session ${item.session.session_id} is not ready`);
    }
    if (item.navigationPolicyError) {
      const error = item.navigationPolicyError;
      item.navigationPolicyError = null;
      await (item.failureClosePromise ?? this.#fail(item, 'UNTRUSTED_ORIGIN'));
      throw error;
    }
    try {
      await assertNavigationTarget(item.page.url(), item.session.allowed_origins);
    } catch (error) {
      await (item.failureClosePromise ?? this.#fail(item, 'UNTRUSTED_ORIGIN'));
      throw error;
    }
  }

  async open({ engine = 'chromium', url, allowedOrigins = [], headless = true, signal } = {}) {
    if (!Object.hasOwn(BROWSERS, engine)) throw browserError('UNSUPPORTED_CAPABILITY', `browser engine ${engine} is unavailable`);
    if (typeof url !== 'string' || url.trim() === '') throw browserError('INVALID_INPUT', 'url is required');
    if (!Array.isArray(allowedOrigins) || allowedOrigins.some(origin => typeof origin !== 'string' || origin.trim() === '')) throw browserError('INVALID_INPUT', 'allowedOrigins must contain non-empty strings');
    let target;
    try {
      target = new URL(url);
    } catch {
      throw browserError('INVALID_INPUT', 'url must be an absolute URL');
    }
    if (!['http:', 'https:'].includes(target.protocol)) throw browserError('INVALID_INPUT', 'url must use http or https');
    if (allowedOrigins.some(origin => origin.includes('*'))) throw browserError('INVALID_INPUT', 'allowedOrigins cannot contain wildcard hosts');
    await assertNavigationTarget(url, allowedOrigins);
    throwIfAborted(signal);

    const sessionId = `bs_${randomUUID()}`;
    let browser;
    let context;
    let page;
    let cleanupPromise;
    const item = {
      session: {
        session_id: sessionId,
        state: 'starting',
        revision: 0,
        created_at: new Date().toISOString(),
        engine,
        backend: 'playwright',
        browser_version: null,
        url: target.href,
        allowed_origins: [...allowedOrigins],
        capabilities: ['page.goto', 'page.title', 'inspect.dom', 'inspect.console', 'inspect.network', 'inspect.a11y', 'inspect.css', 'inspect.storage', 'inspect.performance'],
      },
      browser: null,
      context: null,
      page: null,
      consoleMessages: [],
      consoleTruncated: false,
      networkEvents: [],
      networkTruncated: false,
      controlRefs: new Map(),
      documentGeneration: 0,
      navigationPolicyError: null,
    };
    const cleanup = () => {
      if (!cleanupPromise) cleanupPromise = closeResources(context, browser);
      return cleanupPromise;
    };
    const abortOpen = () => {
      if (!browser) return;
      void cleanup();
    };
    try {
      browser = await BROWSERS[engine].launch({ headless, timeout: OPEN_TIMEOUT_MS });
      item.browser = browser;
      this.#sessions.set(sessionId, item);
      signal?.addEventListener('abort', abortOpen, { once: true });
      throwIfAborted(signal);
      context = await browser.newContext();
      item.context = context;
      throwIfAborted(signal);
      page = await context.newPage();
      item.page = page;
      browser.on('disconnected', () => this.#fail(item));
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) {
          item.documentGeneration++;
          this.#clearControlRefs(item, false);
          void assertNavigationTarget(frame.url(), allowedOrigins).catch(error => {
            item.navigationPolicyError ??= error;
          });
        }
      });
      await page.route('**/*', async (route, request) => {
        if (!request.isNavigationRequest()) return route.continue();
        let mainFrame = true;
        try {
          mainFrame = request.frame() === page.mainFrame();
        } catch {}
        if (!mainFrame) return route.continue();
        try {
          await assertNavigationTarget(request.url(), allowedOrigins);
          await route.continue();
        } catch (error) {
          item.navigationPolicyError ??= error;
          await route.abort('blockedbyclient').catch(() => {});
        }
      });
      page.on('close', () => this.#fail(item));
      throwIfAborted(signal);
      if (item.session.state === 'failed') throw browserError('BROWSER_DISCONNECTED', 'browser session became unavailable during startup');
      const consoleMessages = [];
      let consoleTruncated = false;
      page.on('console', message => {
        if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
          consoleTruncated = true;
          return;
        }
        consoleMessages.push({ type: message.type(), text: message.text().slice(0, MAX_TEXT) });
      });
      item.consoleMessages = consoleMessages;
      Object.defineProperty(item, 'consoleTruncated', { get: () => consoleTruncated });
      const networkEvents = [];
      let networkTruncated = false;
      const recordNetwork = event => {
        if (networkEvents.length >= MAX_NETWORK_EVENTS) {
          networkTruncated = true;
          return;
        }
        networkEvents.push(event);
      };
      page.on('request', request => recordNetwork({ kind: 'request', url: request.url().slice(0, MAX_TEXT), method: request.method(), resource_type: request.resourceType() }));
      page.on('response', response => recordNetwork({ kind: 'response', url: response.url().slice(0, MAX_TEXT), status: response.status() }));
      item.networkEvents = networkEvents;
      Object.defineProperty(item, 'networkTruncated', { get: () => networkTruncated });
      await page.goto(target.href, { waitUntil: 'load', timeout: OPEN_TIMEOUT_MS });
      throwIfAborted(signal);
      if (item.session.state === 'failed') throw browserError('BROWSER_DISCONNECTED', 'browser session became unavailable during startup');
      if (item.navigationPolicyError) throw item.navigationPolicyError;
      const finalUrl = await assertNavigationTarget(page.url(), allowedOrigins);
      item.session = {
        ...item.session,
        state: 'ready',
        browser_version: browser.version(),
        url: finalUrl.href,
      };
      return copy(item.session);
    } catch (error) {
      if (item.navigationPolicyError) error = item.navigationPolicyError;
      const closed = await cleanup();
      item.browser = item.context = item.page = null;
      item.session = { ...item.session, state: error.code === 'UNTRUSTED_ORIGIN' || item.session.state === 'failed' || !closed ? 'failed' : 'closed', revision: item.session.revision + 1 };
      if (error.code) throw error;
      throw browserError('BROWSER_LAUNCH_FAILED', String(error.message));
    } finally {
      signal?.removeEventListener('abort', abortOpen);
    }
  }

  async discoverControls(sessionId, { limit = MAX_CONTROL_COUNT, publicSessionId = sessionId } = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CONTROL_COUNT) throw browserError('INVALID_INPUT', 'control limit must be an integer from 1 to 64');
    await this.#assertAllowed(item);
    this.#clearControlRefs(item);

    const page = item.page;
    const pageUrl = page.url();
    const pageOrigin = new URL(pageUrl).origin;
    const generation = item.documentGeneration;
    const matches = page.locator(CONTROL_SELECTOR);
    const controls = [];
    const pendingReferences = [];
    let truncated = false;
    try {
      const count = await matches.count();
      truncated = count > limit;
      for (let index = 0; index < Math.min(count, limit); index++) {
        const locator = matches.nth(index);
        const element = await locator.elementHandle();
        if (!element) throw browserError('STALE_REFERENCE', 'control changed during discovery');
        const [visible, enabled, snapshot, metadata] = await Promise.all([
          locator.isVisible(),
          locator.isEnabled(),
          locator.ariaSnapshot(),
          element.evaluate(element => {
            const type = element.getAttribute('type')?.toLowerCase();
            let kind = 'button';
            if (element.localName === 'a') kind = 'link';
            else if (element.localName === 'input' && (type === 'checkbox' || type === 'radio')) kind = type;
            else if (element.localName === 'select') kind = 'select';
            else if (element.localName === 'textarea') kind = 'textarea';
            return { kind, name: element.getAttribute('aria-label') ?? element.getAttribute('title') ?? '' };
          }),
        ]);
        const name = controlName(snapshot, metadata.name);
        if (name.length > 256) truncated = true;
        const control_ref = randomUUID();
        pendingReferences.push([control_ref, {
          publicSessionId,
          page,
          url: pageUrl,
          origin: pageOrigin,
          generation,
          element,
        }]);
        controls.push({
          control_ref,
          kind: metadata.kind,
          accessible_name: name.slice(0, 256),
          visible,
          enabled,
          disabled: !enabled,
        });
      }

      const url = page.url();
      const title = await page.title();
      if (url.length > MAX_TEXT || title.length > MAX_TEXT) truncated = true;
      await this.#assertAllowed(item);
      if (item.page !== page || item.documentGeneration !== generation || url !== pageUrl) {
        throw browserError('STALE_REFERENCE', 'page changed while controls were discovered');
      }
      for (const [controlRef, reference] of pendingReferences) item.controlRefs.set(controlRef, reference);
      return {
        page: { url: url.slice(0, MAX_TEXT), origin: new URL(url).origin, title: title.slice(0, MAX_TEXT) },
        controls,
        truncated,
      };
    } catch (error) {
      for (const [, reference] of pendingReferences) void reference.element.dispose().catch(() => {});
      if (error.code === 'UNTRUSTED_ORIGIN') throw error;
      if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
      throw error;
    }
  }

  async clickControl(sessionId, controlRef, { publicSessionId = sessionId } = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    let timer;
    let activeReference;
    try {
      await this.#assertAllowed(item);
      activeReference = item.controlRefs.get(controlRef);
      const page = item.page;
      const url = page.url();
      if (!activeReference || activeReference.publicSessionId !== publicSessionId || activeReference.page !== page ||
          activeReference.generation !== item.documentGeneration || activeReference.url !== url ||
          activeReference.origin !== new URL(url).origin) {
        throw browserError('STALE_REFERENCE', 'control reference is stale');
      }

      const attempt = async () => {
        let connected;
        try {
          connected = await activeReference.element.evaluate(element => element.isConnected && element.ownerDocument === document);
        } catch {
          throw browserError('STALE_REFERENCE', 'control reference is stale');
        }
        if (!connected) throw browserError('STALE_REFERENCE', 'control reference is stale');
        let visible;
        let enabled;
        try {
          [visible, enabled] = await Promise.all([activeReference.element.isVisible(), activeReference.element.isEnabled()]);
        } catch {
          throw browserError('STALE_REFERENCE', 'control reference is stale');
        }
        if (!visible || !enabled) throw browserError('CONTROL_NOT_ACTIONABLE', 'control is hidden or disabled');
        await this.#assertAllowed(item);
        await activeReference.element.click({ timeout: ACTION_TIMEOUT_MS });
        await this.#assertAllowed(item);
        const finalUrl = page.url();
        const title = await page.title();
        await this.#assertAllowed(item);
        return {
          url: finalUrl.slice(0, MAX_TEXT),
          origin: new URL(finalUrl).origin,
          title: title.slice(0, MAX_TEXT),
        };
      };
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(browserError('ACTION_TIMEOUT', 'browser click exceeded 5 seconds')), ACTION_TIMEOUT_MS);
      });
      try {
        return await Promise.race([attempt(), timeout]);
      } catch (error) {
        if (item.navigationPolicyError) await this.#assertAllowed(item);
        if (error.code === 'UNTRUSTED_ORIGIN') {
          await (item.failureClosePromise ?? this.#fail(item, 'UNTRUSTED_ORIGIN'));
          throw error;
        }
        if (error.code === 'ACTION_TIMEOUT' || error.name === 'TimeoutError') {
          await (item.failureClosePromise ?? this.#fail(item, 'ACTION_TIMEOUT'));
          throw browserError('ACTION_TIMEOUT', 'browser click exceeded 5 seconds');
        }
        if (['STALE_REFERENCE', 'CONTROL_NOT_ACTIONABLE', 'SESSION_CLOSED'].includes(error.code)) throw error;
        const message = String(error.message);
        if (/detached|not attached/i.test(message)) throw browserError('STALE_REFERENCE', 'control reference is stale');
        if (/not visible|not enabled/i.test(message)) throw browserError('CONTROL_NOT_ACTIONABLE', 'control is hidden or disabled');
        if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) {
          throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
        }
        await (item.failureClosePromise ?? this.#fail(item, 'BROWSER_ACTION_FAILED'));
        throw browserError('BROWSER_ACTION_FAILED', 'browser click failed');
      }
    } finally {
      clearTimeout(timer);
      this.#clearControlRefs(item);
      if (activeReference) void activeReference.element.dispose().catch(() => {});
    }
  }

  async inspect(sessionId, source = 'summary', options = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    await this.#assertAllowed(item);
    const base = { session_id: sessionId, state: item.session.state, url: item.page.url() };
    if (source === 'summary') {
      const title = await item.page.title();
      await this.#assertAllowed(item);
      return { ...base, title: title.slice(0, MAX_TEXT) };
    }
    if (source === 'dom') {
      const body_text = await item.page.locator('body').innerText();
      await this.#assertAllowed(item);
      return { ...base, body_text: body_text.slice(0, MAX_TEXT) };
    }
    if (source === 'console') return { ...base, messages: item.consoleMessages.map(message => ({ ...message })), truncated: item.consoleTruncated };
    if (source === 'network') return { ...base, events: item.networkEvents.map(event => ({ ...event })), truncated: item.networkTruncated };
    if (source === 'css') {
      const selector = options.selector;
      if (typeof selector !== 'string' || selector.length === 0 || selector.length > 256) throw browserError('INVALID_INPUT', 'css selector must be 1 to 256 characters');
      const locator = item.page.locator(selector);
      const [box, computed] = await Promise.all([
        locator.boundingBox(),
        locator.evaluate(element => {
          const style = getComputedStyle(element);
          return { display: style.display, position: style.position, color: style.color, background_color: style.backgroundColor, width: style.width, height: style.height };
        }),
      ]);
      await this.#assertAllowed(item);
      return { ...base, selector, computed, box };
    }
    if (source === 'storage') {
      const cookies = (await item.context.cookies()).slice(0, 64).map(cookie => ({
        name: cookie.name,
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.expires,
        http_only: cookie.httpOnly,
        secure: cookie.secure,
        same_site: cookie.sameSite,
      }));
      const storage = await item.page.evaluate(() => ({ origin: location.origin, keys: Object.keys(localStorage).slice(0, 64) }));
      await this.#assertAllowed(item);
      return { ...base, cookies, origins: [{ origin: storage.origin, keys: storage.keys }], truncated: cookies.length >= 64 || storage.keys.length >= 64 };
    }
    if (source === 'performance') {
      const navigation = await item.page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0];
        return entry ? { type: entry.type, duration_ms: entry.duration, dom_content_loaded_ms: entry.domContentLoadedEventEnd, load_event_ms: entry.loadEventEnd, transfer_size: entry.transferSize } : null;
      });
      await this.#assertAllowed(item);
      return { ...base, navigation };
    }
    if (source === 'a11y') {
      const snapshot = await item.page.locator('body').ariaSnapshot();
      await this.#assertAllowed(item);
      return { ...base, snapshot: snapshot.slice(0, MAX_TEXT), truncated: snapshot.length > MAX_TEXT };
    }
    throw browserError('UNSUPPORTED_INSPECTION', `inspection source ${source} is unavailable`);
  }

  async close(sessionId) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (item.session.state === 'closed') return copy(item.session);
    this.#clearControlRefs(item);
    if (item.closePromise) {
      await item.closePromise;
      return copy(item.session);
    }
    item.closePromise = (async () => {
      item.session = { ...item.session, state: 'closing' };
      const closed = await closeResources(item.context, item.browser);
      item.browser = item.context = item.page = null;
      if (!closed) {
        item.session = { ...item.session, state: 'failed', revision: item.session.revision + 1 };
        throw browserError('BROWSER_CLOSE_FAILED', 'browser session could not be closed');
      }
      item.session = { ...item.session, state: 'closed', revision: item.session.revision + 1 };
    })();
    try {
      await item.closePromise;
      return copy(item.session);
    } finally {
      item.closePromise = null;
    }
  }

  async closeAll() {
    const results = await Promise.allSettled([...this.#sessions.keys()].map(sessionId => this.close(sessionId)));
    if (results.some(result => result.status === 'rejected')) {
      throw browserError('BROWSER_CLOSE_FAILED', 'one or more browser sessions could not be closed');
    }
  }
}
