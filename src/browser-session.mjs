import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { chromium, firefox, webkit } from 'playwright';
import { BrowserSupervisor } from './browser-supervisor.mjs';

const BROWSERS = { chromium, firefox, webkit };
const MAX_TEXT = 4096;
const MAX_CONSOLE_MESSAGES = 64;
const MAX_NETWORK_EVENTS = 128;
const CLOSE_TIMEOUT_MS = 5000;
const OPEN_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 5000;
const MAX_PREVIEW_PIXELS = 12_000_000;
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
  let timer;
  try {
    return await Promise.race([
      (async () => {
        await context?.close();
        await browser?.close();
        return true;
      })().catch(() => false),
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
function cssRule({ selector, media, declarations }) {
  const rule = `${selector} { ${declarations.map(({ property, value }) => `${property}: ${value} !important`).join('; ')} }`;
  return media ? `@media ${media} { ${rule} }` : rule;
}

function validateViewport(viewport, { initial = false } = {}) {
  if (!viewport || typeof viewport !== 'object' || Array.isArray(viewport)) {
    throw browserError('INVALID_INPUT', 'viewport must be an object');
  }
  const allowed = new Set(['width', 'height', 'device_scale_factor', 'reduced_motion']);
  if (Object.keys(viewport).some(key => !allowed.has(key))) throw browserError('INVALID_INPUT', 'viewport contains an unsupported field');
  if (!Number.isInteger(viewport.width) || viewport.width < 1 || viewport.width > 4096 ||
      !Number.isInteger(viewport.height) || viewport.height < 1 || viewport.height > 4096) {
    throw browserError('INVALID_INPUT', 'viewport width and height must be integers from 1 to 4096');
  }
  if (viewport.device_scale_factor !== undefined &&
      (!Number.isFinite(viewport.device_scale_factor) || viewport.device_scale_factor < 0.5 || viewport.device_scale_factor > 3)) {
    throw browserError('INVALID_INPUT', 'viewport device_scale_factor must be between 0.5 and 3');
  }
  if (viewport.reduced_motion !== undefined && typeof viewport.reduced_motion !== 'boolean') {
    throw browserError('INVALID_INPUT', 'viewport reduced_motion must be boolean');
  }
  if (!initial && viewport.device_scale_factor !== undefined) {
    throw browserError('UNSUPPORTED_CAPABILITY', 'device_scale_factor cannot be changed after browser session startup');
  }
}

function cssLocator(page, selector) {
  if (typeof selector !== 'string' || selector.length < 1 || selector.length > 256 || selector.includes('>>')) {
    throw browserError('INVALID_INPUT', 'selector must be a bounded CSS selector');
  }
  return page.locator(`css=${selector}`);
}

async function requireUniqueCssTarget(page, selector) {
  const locator = cssLocator(page, selector);
  try {
    if (await locator.count() !== 1) throw browserError('INVALID_INPUT', 'CSS selector must match exactly one element');
  } catch (error) {
    if (error.code === 'INVALID_INPUT') throw error;
    throw browserError('INVALID_INPUT', 'CSS selector is invalid');
  }
  return locator;
}

async function computedStyle(locator) {
  return locator.evaluate(element => {
    const style = getComputedStyle(element);
    return {
      display: style.display,
      position: style.position,
      color: style.color,
      background_color: style.backgroundColor,
      width: style.width,
      height: style.height,
      margin_top: style.marginTop,
      margin_right: style.marginRight,
      margin_bottom: style.marginBottom,
      margin_left: style.marginLeft,
      opacity: style.opacity,
    };
  });
}

export class BrowserSessionManager extends EventEmitter {
  #sessions = new Map();
  #supervisor;

  constructor({ diagnosticFd = null } = {}) {
    super();
    this.#supervisor = new BrowserSupervisor({ diagnosticFd });
  }

  retainedResources() {
    return this.#supervisor.retainedResources();
  }
  #clearControlRefs(item, dispose = true) {
    if (dispose) {
      for (const reference of item.controlRefs.values()) void reference.element.dispose().catch(() => {});
    }
    item.controlRefs.clear();
  }
  async #closeItemResources(item, context = item.context, browser = item.browser) {
    const clientClosed = await closeResources(context, browser);
    const guardianClosed = item.supervisorGeneration === null
      ? await this.#supervisor.close(item.session.session_id)
      : await this.#supervisor.close(item.session.session_id, item.supervisorGeneration);
    return clientClosed && guardianClosed;
  }


  #fail(item, code = 'BROWSER_DISCONNECTED') {
    if (!['starting', 'ready'].includes(item.session.state)) return;
    this.#clearControlRefs(item);
    item.session = { ...item.session, state: 'failed', revision: item.session.revision + 1 };
    const { context, browser } = item;
    item.context = item.browser = item.page = null;
    item.failureClosePromise = this.#closeItemResources(item, context, browser).then(closed => {
      if (!closed) item.session = { ...item.session, state: 'cleanup_unverified', revision: item.session.revision + 1 };
      return closed;
    });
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


  async #applyCandidateManifest(item, page = item.page, expectedGeneration) {
    if (!item.candidateManifest || !page || page.isClosed()) return;
    const url = page.url();
    await assertNavigationTarget(url, item.session.allowed_origins);
    const rules = [];
    for (const patch of item.candidateManifest) {
      await requireUniqueCssTarget(page, patch.selector);
      rules.push(cssRule(patch));
    }
    if (expectedGeneration !== undefined &&
        (item.documentGeneration !== expectedGeneration || page.url() !== url)) return;
    if (item.candidateStyleElement) {
      await item.candidateStyleElement.evaluate(element => element.remove()).catch(() => {});
      await item.candidateStyleElement.dispose().catch(() => {});
      item.candidateStyleElement = null;
    }
    if (rules.length) {
      const element = await page.addStyleTag({ content: rules.join('\n') });
      await element.evaluate((style, marker) => style.setAttribute('data-spectre-candidate-styles', marker), item.styleMarker);
      item.candidateStyleElement = element;
    }
  }

  async documentGeneration(sessionId) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    await this.#assertAllowed(item);
    await item.candidateReplayPromise;
    if (item.candidateStyleError) throw item.candidateStyleError;
    await this.#assertAllowed(item);
    return item.documentGeneration;
  }

  async applyCandidateStyles(sessionId, candidateId, patches, { signal } = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (typeof candidateId !== 'string' || !candidateId || !Array.isArray(patches)) {
      throw browserError('INVALID_INPUT', 'candidateId and patches are required');
    }
    if (signal?.aborted) throw browserError('REQUEST_ABORTED', 'candidate style application canceled');
    await this.#assertAllowed(item);
    const manifest = patches.map(patch => ({
      selector: patch.selector,
      media: patch.media,
      declarations: patch.declarations?.map(declaration => ({ property: declaration.property, value: declaration.value })),
    }));
    const page = item.page;
    const generation = item.documentGeneration;
    const previousManifest = item.candidateManifest;
    item.candidateManifest = manifest;
    try {
      await this.#applyCandidateManifest(item, page);
      if (signal?.aborted) throw browserError('REQUEST_ABORTED', 'candidate style application canceled');
      await this.#assertAllowed(item);
      if (item.page !== page || item.documentGeneration !== generation) {
        throw browserError('STALE_REFERENCE', 'page changed while candidate styles were applied');
      }
      item.candidateStyleError = null;
      return { document_generation: generation };
    } catch (error) {
      item.candidateManifest = previousManifest ?? [];
      try {
        await this.#applyCandidateManifest(item, page, generation);
      } catch (restoreError) {
        item.candidateStyleError = restoreError;
      } finally {
        item.candidateManifest = previousManifest;
      }
      throw error;
    }
  }

  async setViewport(sessionId, viewport) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    validateViewport(viewport);
    await this.#assertAllowed(item);
    await item.page.setViewportSize({ width: viewport.width, height: viewport.height });
    if (viewport.reduced_motion !== undefined) {
      await item.page.emulateMedia({ reducedMotion: viewport.reduced_motion ? 'reduce' : 'no-preference' });
    }
    await this.#assertAllowed(item);
    item.viewport = { ...item.viewport, ...viewport };
  }
  viewport(sessionId) {
    const item = this.#sessions.get(sessionId);
    if (!item || item.session.state !== 'ready' || !item.page) throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
    return { ...item.viewport };
  }


  async inspectComputedStyle(sessionId, selector) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    await item.candidateReplayPromise;
    if (item.candidateStyleError) throw item.candidateStyleError;
    await this.#assertAllowed(item);
    const locator = await requireUniqueCssTarget(item.page, selector);
    const [computed, box] = await Promise.all([computedStyle(locator), locator.boundingBox()]);
    await this.#assertAllowed(item);
    return { selector, computed, box };
  }

  async open({ engine = 'chromium', url, allowedOrigins = [], headless = true, signal, viewport } = {}) {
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
    if (viewport !== undefined) validateViewport(viewport, { initial: true });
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
      supervisorGeneration: null,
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
      candidateManifest: null,
      styleMarker: randomUUID(),
      candidateStyleError: null,
      viewport: { width: viewport?.width ?? 1280, height: viewport?.height ?? 720, device_scale_factor: viewport?.device_scale_factor ?? 1, reduced_motion: viewport?.reduced_motion ?? false },
    };
    const cleanup = () => {
      if (!cleanupPromise) cleanupPromise = item.failureClosePromise ?? this.#closeItemResources(item, context, browser);
      return cleanupPromise;
    };
    const abortOpen = () => {
      void cleanup();
    };
    this.#sessions.set(sessionId, item);
    try {
      signal?.addEventListener('abort', abortOpen, { once: true });
      throwIfAborted(signal);
      const supervised = await this.#supervisor.start(sessionId, engine, headless);
      item.supervisorGeneration = supervised.generation;
      throwIfAborted(signal);
      browser = await BROWSERS[engine].connect(supervised.endpoint, { timeout: OPEN_TIMEOUT_MS });
      item.browser = browser;
      throwIfAborted(signal);
      context = await browser.newContext(viewport ? {
        viewport: { width: viewport.width, height: viewport.height },
        ...(viewport.device_scale_factor === undefined ? {} : { deviceScaleFactor: viewport.device_scale_factor }),
        ...(viewport.reduced_motion === undefined ? {} : { reducedMotion: viewport.reduced_motion ? 'reduce' : 'no-preference' }),
      } : {});
      item.context = context;
      throwIfAborted(signal);
      page = await context.newPage();
      item.page = page;
      browser.on('disconnected', () => this.#fail(item));
      const pendingMainFrameRequests = new Set();
      const isMainFrameNavigation = request => {
        if (!request.isNavigationRequest()) return false;
        try {
          return request.frame() === page.mainFrame();
        } catch {
          return false;
        }
      };
      page.on('request', request => {
        if (isMainFrameNavigation(request)) pendingMainFrameRequests.add(request);
      });
      page.on('requestfailed', request => pendingMainFrameRequests.delete(request));
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) {
          if (pendingMainFrameRequests.size) {
            item.documentGeneration++;
            pendingMainFrameRequests.clear();
          }
          this.#clearControlRefs(item, false);
          void assertNavigationTarget(frame.url(), allowedOrigins).catch(error => {
            item.navigationPolicyError ??= error;
          });
        }
      });
      page.on('domcontentloaded', () => {
        const generation = item.documentGeneration;
        const replay = this.#applyCandidateManifest(item, page, generation).then(() => {
          if (item.documentGeneration === generation) item.candidateStyleError = null;
        }).catch(error => {
          item.candidateStyleError = error;
        });
        item.candidateReplayPromise = replay;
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
      page.on('requestfailed', request => recordNetwork({
        kind: 'request_failed',
        method: request.method(),
        resource_type: request.resourceType(),
        failure: request.failure()?.errorText?.slice(0, MAX_TEXT) ?? 'request failed',
      }));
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
      if (signal?.aborted) error = browserError('REQUEST_ABORTED', 'browser session opening was canceled');
      const closed = await cleanup();
      item.browser = item.context = item.page = null;
      const state = !closed ? 'cleanup_unverified'
        : error.code === 'UNTRUSTED_ORIGIN' || item.session.state === 'failed' ? 'failed' : 'closed';
      item.session = { ...item.session, state, revision: item.session.revision + 1 };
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
      const result = await this.inspectComputedStyle(sessionId, selector);
      return { ...base, ...result };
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

  async capturePreview(sessionId, { signal } = {}) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (signal?.aborted) throw browserError('REQUEST_ABORTED', 'preview capture was canceled');
    await this.#assertAllowed(item);
    const page = item.page;
    const generation = item.documentGeneration;
    const { width, height, device_scale_factor: scale } = item.viewport;
    const pixels = Math.ceil(width * scale) * Math.ceil(height * scale);
    if (pixels > MAX_PREVIEW_PIXELS) {
      throw browserError('PREVIEW_PIXEL_LIMIT', 'preview exceeds the 12 megapixel limit');
    }
    let png;
    try {
      png = await page.screenshot({ type: 'png', fullPage: false, timeout: 2500, signal });
    } catch (error) {
      if (signal?.aborted) throw browserError('REQUEST_ABORTED', 'preview capture was canceled');
      if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) throw browserError('BROWSER_DISCONNECTED', 'browser session is unavailable');
      if (error.name === 'TimeoutError') throw browserError('ACTION_TIMEOUT', 'preview capture exceeded 2.5 seconds');
      throw browserError('BROWSER_ACTION_FAILED', 'preview capture failed');
    }
    await this.#assertAllowed(item);
    if (item.documentGeneration !== generation) throw browserError('STALE_DOCUMENT_GENERATION', 'browser document changed during preview capture');
    if (item.page !== page) throw browserError('SESSION_CLOSED', `session ${sessionId} is not ready`);
    if (png.length > 4 * 1024 * 1024) throw browserError('RESPONSE_TOO_LARGE', 'preview frame exceeds the 4 MiB limit');
    return { png, captured_at: new Date().toISOString(), document_generation: generation };
  }

  async inspectPreviewTarget(sessionId, selector) {
    const item = this.#sessions.get(sessionId);
    if (!item) throw browserError('SESSION_NOT_FOUND', `session ${sessionId} was not found`);
    if (typeof selector !== 'string' || selector.length < 1 || selector.length > 256 || selector.includes('>>')) {
      throw browserError('INVALID_INPUT', 'target selector must be a bounded CSS selector');
    }
    await this.#assertAllowed(item);
    const target = item.page.locator(`css=${selector}`);
    let box;
    try {
      if (await target.count() !== 1) throw browserError('INVALID_INPUT', 'target selector must match exactly one element');
      box = await target.boundingBox();
    } catch (error) {
      if (error.code === 'INVALID_INPUT') throw error;
      if (item.session.state !== 'ready' || !item.page || item.page.isClosed()) {
        throw browserError('BROWSER_DISCONNECTED', 'browser session is unavailable');
      }
      throw browserError('INVALID_INPUT', 'target selector is invalid or stale');
    }
    if (!box || box.width <= 0 || box.height <= 0) throw browserError('INVALID_INPUT', 'selected target is not visible');
    await this.#assertAllowed(item);
    return { selector, box };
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
      const closed = await (item.failureClosePromise ?? this.#closeItemResources(item));
      item.browser = item.context = item.page = null;
      if (!closed) {
        item.session = { ...item.session, state: 'cleanup_unverified', revision: item.session.revision + 1 };
        throw browserError('BROWSER_CLOSE_FAILED', 'browser session shutdown could not be verified');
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
