import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { Agent, request as httpRequest } from 'node:http';
import { createSecureServer } from 'node:http2';
import { connect } from 'node:net';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dirname, '..');
const local = join(root, '.venv/bin/python');
const python = process.env.SYNCLITH_PYTHON ?? (existsSync(local) ? local : 'python3');

/** Starts the production build of a demo application with an empty database. */
export async function startApp(name, port) {
  const directory = mkdtempSync(join(tmpdir(), `bench-${name}-`));
  const child = spawn(
    python,
    [
      '-m',
      'uvicorn',
      '--app-dir',
      `apps/${name}/server`,
      'main:app',
      '--port',
      String(port),
      '--log-level',
      'warning',
    ],
    {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        DATABASE_PATH: join(directory, 'halden.db'),
        STATIC_DIR: join(root, `apps/${name}/web/dist`),
      },
    },
  );
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return child;
    } catch {
      // Not listening yet.
    }
    // Also after an answer that is not OK, which would otherwise be asked for without end.
    await new Promise((done) => setTimeout(done, 100));
  }
  child.kill();
  throw new Error(`${name} did not start`);
}

/**
 * Terminates TLS and speaks HTTP/2 to the browser, like the reverse proxy of a real
 * deployment. Without it the browser would be limited to six parallel requests, which would
 * make the baseline look worse than it is in production.
 */
export async function startHttp2Proxy(port, target) {
  const directory = mkdtempSync(join(tmpdir(), 'bench-tls-'));
  const [key, cert] = [join(directory, 'key.pem'), join(directory, 'cert.pem')];
  const made = spawnSync('openssl', [
    ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost'],
    ...['-keyout', key, '-out', cert],
  ]);
  if (made.status !== 0) throw new Error(String(made.stderr));

  const agent = new Agent({ keepAlive: true, maxSockets: 64 });
  const server = createSecureServer({
    key: readFileSync(key),
    cert: readFileSync(cert),
    allowHTTP1: true,
  });
  const hopByHop = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade']);
  server.on('request', (incoming, outgoing) => {
    const headers = Object.fromEntries(
      Object.entries(incoming.headers).filter(([name]) => !name.startsWith(':')),
    );
    headers.host = incoming.headers[':authority'] ?? incoming.headers.host;
    headers['x-forwarded-proto'] = 'https';
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: target,
        agent,
        method: incoming.method,
        path: incoming.url,
        headers,
      },
      (response) => {
        const kept = Object.entries(response.headers).filter(([name]) => !hopByHop.has(name));
        outgoing.writeHead(response.statusCode, Object.fromEntries(kept));
        response.pipe(outgoing);
      },
    );
    upstream.on('error', () => outgoing.destroy?.());
    incoming.pipe(upstream);
  });
  // WebSockets arrive on a separate HTTP/1.1 connection and are passed through as they are.
  server.on('upgrade', (incoming, socket, head) => {
    const upstream = connect(target, '127.0.0.1', () => {
      const lines = [`${incoming.method} ${incoming.url} HTTP/1.1`];
      for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
        lines.push(`${incoming.rawHeaders[i]}: ${incoming.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    for (const side of [socket, upstream]) {
      side.on('error', () => {
        socket.destroy();
        upstream.destroy();
      });
    }
  });
  await new Promise((done) => server.listen(port, '127.0.0.1', done));
  return server;
}

export function summarize(values) {
  // A measurement that did not happen is null, which would be sorted and reported as 0 ms.
  if (values.length === 0 || !values.every(Number.isFinite)) {
    throw new Error(`Cannot summarize incomplete measurements: ${JSON.stringify(values)}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  // Nearest-rank percentiles: every reported number is one that was really measured.
  const at = (p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
  const round = (value) => Math.round(value * 10) / 10;
  return {
    n: sorted.length,
    median: round(at(0.5)),
    p95: round(at(0.95)),
    min: round(sorted[0]),
    max: round(sorted.at(-1)),
  };
}

export function environment(extra = {}) {
  return {
    date: new Date().toISOString().slice(0, 10),
    cpu: cpus()[0].model,
    cores: cpus().length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()}`,
    node: process.version,
    ...extra,
  };
}
