// The API must listen on loopback only by default: Caddy proxies to
// 127.0.0.1, and a server bound to all interfaces is reachable directly over
// plain HTTP from the internet. Boots the real entrypoint (src/index.js) and
// checks where it actually accepts connections.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ENTRY = path.resolve(__dirname, '../src/index.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

// First non-internal IPv4 address on this machine, or null if there is none.
function externalIPv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return null;
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    sock.setTimeout(2000);
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

// Start src/index.js and resolve once it logs that it is listening.
function startServer(extraEnv) {
  const env = { ...process.env, ...extraEnv };
  if (!('LISTEN_HOST' in extraEnv)) delete env.LISTEN_HOST;
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const ready = new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 10000);
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/LiftLog API running on port (\d+) \(host ([^)]+)\)/);
      if (m) {
        clearTimeout(timer);
        resolve(`${m[2]}:${m[1]}`);
      }
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${out}`));
    });
  });
  return { child, ready };
}

test('API listens on 127.0.0.1 by default, not on external interfaces', async (t) => {
  const port = await freePort();
  // HOST is deliberately ignored (it is often the machine's hostname).
  const { child, ready } = startServer({ PORT: String(port), HOST: '0.0.0.0' });
  t.after(() => child.kill());

  const listening = await ready;
  assert.strictEqual(listening, `127.0.0.1:${port}`);
  assert.strictEqual(await canConnect('127.0.0.1', port), true, 'loopback should accept');

  const ext = externalIPv4();
  if (!ext) {
    t.diagnostic('no external IPv4 interface; skipped the external-refusal check');
    return;
  }
  assert.strictEqual(await canConnect(ext, port), false, `external ${ext} must not accept`);
});

test('LISTEN_HOST overrides the bind address', async (t) => {
  // 127.0.0.2 is loopback on Linux but a different address from the default,
  // so this proves the override is used without ever binding publicly.
  const port = await freePort();
  const { child, ready } = startServer({ PORT: String(port), LISTEN_HOST: '127.0.0.2' });
  t.after(() => child.kill());

  assert.strictEqual(await ready, `127.0.0.2:${port}`);
  assert.strictEqual(await canConnect('127.0.0.2', port), true, '127.0.0.2 should accept');
  assert.strictEqual(await canConnect('127.0.0.1', port), false, '127.0.0.1 must not accept');
});
