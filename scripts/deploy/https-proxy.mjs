/**
 * Minimal HTTPS reverse proxy for local TLS/deployment validation.
 * Not a production proxy: use Caddy/nginx/systemd for real deployments.
 *
 * Env:
 *   PFX_PATH, PFX_PASSPHRASE, LISTEN_PORT (default 4443), TARGET_PORT (4301)
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const pfxPath = process.env.PFX_PATH;
const passphrase = process.env.PFX_PASSPHRASE;
const listenPort = Number(process.env.LISTEN_PORT ?? 4443);
const targetPort = Number(process.env.TARGET_PORT ?? 4301);
if (!pfxPath || !passphrase) {
  console.error('PFX_PATH and PFX_PASSPHRASE are required');
  process.exit(1);
}

const server = https.createServer(
  { pfx: fs.readFileSync(pfxPath), passphrase },
  (req, res) => {
    const headers = { ...req.headers };
    // Overwrite, do not append, client-supplied forwarding headers.
    headers['x-forwarded-proto'] = 'https';
    headers['x-forwarded-host'] = req.headers.host ?? 'localhost';
    headers['x-forwarded-for'] = req.socket.remoteAddress ?? '127.0.0.1';
    const upstream = http.request(
      { host: '127.0.0.1', port: targetPort, method: req.method, path: req.url, headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`proxy error: ${err.message}`);
    });
    req.pipe(upstream);
  },
);

server.listen(listenPort, '127.0.0.1', () => {
  console.log(`HTTPS proxy listening on https://127.0.0.1:${listenPort} -> 127.0.0.1:${targetPort}`);
});
