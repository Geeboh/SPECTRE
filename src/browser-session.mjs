import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright';

const BROWSERS = { chromium, firefox, webkit };
const MAX_TEXT = 4096;
const MAX_CONSOLE_MESSAGES = 64;
const MAX_NETWORK_EVENTS = 128;
const CLOSE_TIMEOUT_MS = 5000;
const OPEN_TIMEOUT_MS = 30_000;
const MAX_CONTROL_COUNT = 64;
const CONTROL_SELECTOR = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"], input[type="checkbox"], input[type="radio"], select, textarea, a[href]';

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

  #fail(item, code = 'BROWSER_DISCONNECTED') {
    if (!['starting', 'ready'].includes(item.session.state)) return;
    item.session = { ...item.session, state: 'failed', revision: item.session.revision + 1 };
    const { context, browser } = item;
    item.context = item.browser = item.page = null;
    void closeResources(context, browser);
    this.emit('failed', item.session.session_id, code);
  }

  #assertAllowed(item) {
    if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) {
      throw browserError('SESSION_CLOSED', `session ${item.session.session_id} is not ready`);
    }
    let origin;
    try {
      origin = new URL(item.page.url()).origin;
    } catch {}
    if (!item.session.allowed_origins.includes(origin)) {
      this.#fail(item, 'UNTRUSTED_ORIGIN');
      throw browserError('UNTRUSTED_ORIGIN', `origin ${origin ?? 'unknown'} is not allowlisted`);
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
    if (!allowedOrigins.includes(target.origin)) throw browserError('UNTRUSTED_ORIGIN', `origin ${target.origin} is not allowlisted`);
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
      await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: OPEN_TIMEOUT_MS });
      throwIfAborted(signal);
      if (item.session.state === 'failed') throw browserError('BROWSER_DISCONNECTED', 'browser session became unavailable during startup');
      const finalUrl = new URL(page.url());
      if (!allowedOrigins.includes(finalUrl.origin)) throw browserError('UNTRUSTED_ORIGIN', `origin ${finalUrl.origin} is not allowlisted`);
      item.session = {
        ...item.session,
        state: 'ready',
        browser_version: browser.version(),
        url: finalUrl.href,
      };
      return copy(item.session);
    } catch (error) {
      const closed = await cleanup();
      item.browser = item.context = item.page = null;
      item.session = { ...item.session, state: error.code === 'UNTRUSTED_ORIGIN' || item.session.state === 'failed' || !closed ? 'failed' : 'closed', revision: item.session.revision + 1 };
      if (error.code) throw error;
      throw browserError('BROWSER_LAUNCH_FAILED', String(error.message));
    } finally {
      signal?.removeEventListener('abort', abortOpen);
    }
  }

  async discoverControls(sessionId, { limit = MAX_CONTROL_COUNT } = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CONTROL_COUNT) throw browserError('INVALID_INPUT', 'control limit must be an integer from 1 to 64');
    this.#assertAllowed(item);

    const matches = item.page.locator(CONTROL_SELECTOR);
    const controls = [];
    let truncated = false;
    try {
      const count = await matches.count();
      truncated = count > limit;
      for (let index = 0; index < Math.min(count, limit); index++) {
        const locator = matches.nth(index);
        const [visible, enabled, snapshot, metadata] = await Promise.all([
          locator.isVisible(),
          locator.isEnabled(),
          locator.ariaSnapshot(),
          locator.evaluate(element => {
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
        controls.push({
          control_ref,
          kind: metadata.kind,
          accessible_name: name.slice(0, 256),
          visible,
          enabled,
          disabled: !enabled,
        });
      }

      const url = item.page.url();
      const title = await item.page.title();
      if (url.length > MAX_TEXT || title.length > MAX_TEXT) truncated = true;
      this.#assertAllowed(item);
      return {
        page: { url: url.slice(0, MAX_TEXT), origin: new URL(url).origin, title: title.slice(0, MAX_TEXT) },
        controls,
        truncated,
      };
    } catch (error) {
      if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
      throw error;
    }
  }

  async inspect(sessionId, source = 'summary', options = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    this.#assertAllowed(item);
    const base = { session_id: sessionId, state: item.session.state, url: item.page.url() };
    if (source === 'summary') {
      const title = await item.page.title();
      this.#assertAllowed(item);
      return { ...base, title: title.slice(0, MAX_TEXT) };
    }
    if (source === 'dom') {
      const body_text = await item.page.locator('body').innerText();
      this.#assertAllowed(item);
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
      this.#assertAllowed(item);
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
      this.#assertAllowed(item);
      return { ...base, cookies, origins: [{ origin: storage.origin, keys: storage.keys }], truncated: cookies.length >= 64 || storage.keys.length >= 64 };
    }
    if (source === 'performance') {
      const navigation = await item.page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0];
        return entry ? { type: entry.type, duration_ms: entry.duration, dom_content_loaded_ms: entry.domContentLoadedEventEnd, load_event_ms: entry.loadEventEnd, transfer_size: entry.transferSize } : null;
      });
      this.#assertAllowed(item);
      return { ...base, navigation };
    }
    if (source === 'a11y') {
      const snapshot = await item.page.locator('body').ariaSnapshot();
      this.#assertAllowed(item);
      return { ...base, snapshot: snapshot.slice(0, MAX_TEXT), truncated: snapshot.length > MAX_TEXT };
    }
    throw browserError('UNSUPPORTED_INSPECTION', `inspection source ${source} is unavailable`);
  }

  async close(sessionId) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (item.session.state === 'closed') return copy(item.session);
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
