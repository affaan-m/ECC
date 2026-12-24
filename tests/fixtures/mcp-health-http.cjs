'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');

function statusForRequest(method, url, headers) {
  assert.equal(method, 'GET');
  const status = Number(/^\/mcp\/(400|401|404|406|503)$/.exec(url.pathname)?.[1]);
  assert.ok(status, 'expected a fixture URL');
  if (status === 406) {
    assert.doesNotMatch(String(headers.accept || ''), /text\/event-stream/);
  }
  return status;
}

if (require.main === module) {
  const server = http.createServer((req, res) => {
    if (req.url === '/ready') {
      res.end();
      return;
    }
    res.writeHead(statusForRequest(req.method, new URL(req.url, 'http://127.0.0.1'), req.headers));
    res.end();
  });
  server.once('error', error => process.send({ error: error.code }));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
} else {
  // When loopback is unavailable, supply a synthetic response at the HTTP
  // boundary while the real child hook handles the request outcome and cache.
  http.request = (url, options, respond) => {
    assert.equal(url.origin, 'http://mcp-health-fixture.invalid');
    const statusCode = statusForRequest(options.method, url, options.headers);
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.end = () => queueMicrotask(() => respond({ statusCode, resume() {}, destroy() {} }));
    return request;
  };
}
