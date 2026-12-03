/**
 * Wait for the API to be healthy before starting Vite in development.
 * Uses node:http instead of fetch to avoid Windows/undici exit-handle issues.
 */
import http from 'node:http';

const url = new URL(process.env.API_HEALTH_URL ?? 'http://127.0.0.1:4000/api/health');
const timeoutMs = Number(process.env.API_WAIT_TIMEOUT_MS ?? 45_000);

function check() {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
    });
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

async function main() {
  const started = Date.now();
  console.log(`waiting for ${url.href} ...`);
  while (Date.now() - started < timeoutMs) {
    if (await check()) {
      console.log('API is ready');
      process.exitCode = 0;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  console.error(`API did not become healthy within ${timeoutMs}ms: ${url.href}`);
  process.exitCode = 1;
}

void main();
