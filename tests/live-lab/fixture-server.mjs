import { createReadStream, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../src/selftest/fixture/', import.meta.url)));

export async function startLiveLabFixture({ cssFile, cssText, port = 0 } = {}) {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/error') {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end('Intentional fixture error');
      return;
    }
    let path;
    try { path = resolve(root, `.${decodeURIComponent(pathname === '/' ? '/index.html' : pathname)}`); }
    catch { response.writeHead(400).end(); return; }
    if (path !== root && !path.startsWith(`${root}${sep}`)) { response.writeHead(404).end(); return; }
    if (path === resolve(root, 'styles.css')) {
      if (cssText !== undefined) {
        response.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
        response.end(cssText);
        return;
      }
      if (cssFile) path = resolve(cssFile);
    }
    if (!existsSync(path)) { response.writeHead(404).end('Not found'); return; }
    response.writeHead(200, {
      'content-type': extname(path) === '.css' ? 'text/css; charset=utf-8' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    createReadStream(path).pipe(response);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolveListen();
    });
  });
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    server,
    url,
    origin: new URL(url).origin,
    stop: () => new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose())),
  };
}
