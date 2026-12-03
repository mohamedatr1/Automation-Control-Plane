/**
 * Fault-injection proxy for the live ambiguity test.
 *
 * Forwards everything to n8n, except POST /api/v1/executions/{id}/retry:
 * it forwards the mutation, waits for n8n to accept it, then destroys the
 * client connection without returning the response. This reproduces the real
 * failure mode where the provider applied the mutation but the caller cannot
 * know it. The control plane must record `unknown`, never `completed`.
 */
import http from 'node:http';

const listenPort = Number(process.env.PROXY_PORT ?? 5677);
const targetHost = process.env.TARGET_HOST ?? '127.0.0.1';
const targetPort = Number(process.env.TARGET_PORT ?? 5678);

const server = http.createServer((req, res) => {
  const isAmbiguous = req.method === 'POST' && /\/api\/v1\/executions\/[^/]+\/retry$/.test(req.url ?? '');
  const upstream = http.request(
    {
      host: targetHost,
      port: targetPort,
      method: req.method,
      path: req.url,
      headers: req.headers,
    },
    (upRes) => {
      if (isAmbiguous) {
        console.log(`[proxy] applied ${req.method} ${req.url} -> ${upRes.statusCode}; dropping response`);
        upRes.resume();
        upRes.on('end', () => {
          res.destroy();
        });
        res.on('close', () => {
          /* client gone */
        });
        // Destroy as soon as headers arrive; n8n has already created the execution.
        setTimeout(() => res.destroy(), 25);
        return;
      }
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upstream.on('error', (err) => {
    console.error(`[proxy] upstream error ${err.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'proxy upstream error' }));
  });
  req.pipe(upstream);
});

server.listen(listenPort, '127.0.0.1', () => {
  console.log(`[proxy] listening on http://127.0.0.1:${listenPort} -> ${targetHost}:${targetPort}`);
});
