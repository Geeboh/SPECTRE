import { randomUUID } from 'node:crypto';
import { chromium, firefox, webkit } from 'playwright';

const BROWSERS = { chromium, firefox, webkit };
const MAX_TEXT = 4096;
const MAX_CONSOLE_MESSAGES = 64;
const MAX_NETWORK_EVENTS = 128;

function browserError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function copy(session) {
  return { ...session, allowed_origins: [...session.allowed_origins], capabilities: [...session.capabilities] };
}

export class BrowserSessionManager {
  #sessions = new Map();

  async open({ engine = 'chromium', url, allowedOrigins = [], headless = true } = {}) {
    if (!Object.hasOwn(BROWSERS, engine)) throw browserError('UNSUPPORTED_CAPABILITY', `browser engine ${engine} is unavailable`);
    if (typeof url !== 'string' || url.trim() === '') throw browserError('INVALID_INPUT', 'url is required');
    if (!Array.isArray(allowedOrigins)) throw browserError('INVALID_INPUT', 'allowedOrigins must be an array');
    const target = new URL(url);
    if (!allowedOrigins.includes(target.origin)) throw browserError('UNTRUSTED_ORIGIN', `origin ${target.origin} is not allowlisted`);
    let browser;
    let context;
    try {
      browser = await BROWSERS[engine].launch({ headless });
      context = await browser.newContext();
      const page = await context.newPage();
      const consoleMessages = [];
      let consoleTruncated = false;
      page.on('console', message => {
        if (consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
          consoleTruncated = true;
          return;
        }
        consoleMessages.push({ type: message.type(), text: message.text().slice(0, MAX_TEXT) });
      });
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
      await page.goto(target.href, { waitUntil: 'domcontentloaded' });
      const session = {
        session_id: `bs_${randomUUID()}`,
        state: 'ready',
        revision: 0,
        created_at: new Date().toISOString(),
        engine,
        backend: 'playwright',
        browser_version: browser.version(),
        url: page.url(),
        allowed_origins: [...allowedOrigins],
        capabilities: ['page.goto', 'page.title', 'inspect.dom', 'inspect.console', 'inspect.network', 'inspect.a11y', 'inspect.css', 'inspect.storage', 'inspect.performance'],
      };
      this.#sessions.set(session.session_id, { session, browser, context, page, consoleMessages, get consoleTruncated() { return consoleTruncated; }, networkEvents, get networkTruncated() { return networkTruncated; } });
      return copy(session);
    } catch (error) {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      if (error.code) throw error;
      throw browserError('BROWSER_LAUNCH_FAILED', String(error.message));
    }
  }

  async inspect(sessionId, source = 'summary', options = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (item.session.state !== 'ready') throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
    const base = { session_id: sessionId, state: item.session.state, url: item.page.url() };
    if (source === 'summary') return { ...base, title: (await item.page.title()).slice(0, MAX_TEXT) };
    if (source === 'dom') return { ...base, body_text: (await item.page.locator('body').innerText()).slice(0, MAX_TEXT) };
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
      return { ...base, cookies, origins: [{ origin: storage.origin, keys: storage.keys }], truncated: cookies.length >= 64 || storage.keys.length >= 64 };
    }
    if (source === 'performance') {
      const navigation = await item.page.evaluate(() => {
        const entry = performance.getEntriesByType('navigation')[0];
        return entry ? { type: entry.type, duration_ms: entry.duration, dom_content_loaded_ms: entry.domContentLoadedEventEnd, load_event_ms: entry.loadEventEnd, transfer_size: entry.transferSize } : null;
      });
      return { ...base, navigation };
    }
    if (source === 'a11y') {
      const snapshot = await item.page.locator('body').ariaSnapshot();
      return { ...base, snapshot: snapshot.slice(0, MAX_TEXT), truncated: snapshot.length > MAX_TEXT };
    }
    throw browserError('UNSUPPORTED_INSPECTION', `inspection source ${source} is unavailable`);
  }

  async close(sessionId) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (item.session.state === 'closed') return copy(item.session);
    await item.context.close();
    await item.browser.close();
    item.session = { ...item.session, state: 'closed', revision: item.session.revision + 1 };
    return copy(item.session);
  }
}
