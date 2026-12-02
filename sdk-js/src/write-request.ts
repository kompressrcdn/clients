import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { PassThrough, Readable, pipeline } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib';

const escapeField = (value: string) => value.replaceAll('"', '%22').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

function multipart(form: FormData, headers: Headers): Blob {
  const boundary = 'kompressr-' + randomBytes(24).toString('hex');
  const parts: BlobPart[] = [];
  for (const [name, field] of form) {
    const disposition = '--' + boundary + '\r\nContent-Disposition: form-data; name="' + escapeField(name) + '"';
    if (typeof field === 'string') {
      parts.push(disposition + '\r\n\r\n' + field + '\r\n');
    } else {
      parts.push(disposition + '; filename="' + escapeField(field.name) + '"\r\nContent-Type: ' +
        (field.type || 'application/octet-stream') + '\r\n\r\n', field, '\r\n');
    }
  }
  parts.push('--' + boundary + '--\r\n');
  headers.set('Content-Type', 'multipart/form-data; boundary=' + boundary);
  // Blob composition retains the file-backed parts. Reading begins on stream().
  return new Blob(parts);
}

async function send(req: ClientRequest, body: Blob, stop: AbortSignal) {
  const reader = body.stream().getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  stop.addEventListener('abort', cancel, { once: true });
  try {
    stop.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      if (stop.aborted) break;
      if (chunk.done) break;
      if (!req.write(chunk.value)) await once(req, 'drain', { signal: stop });
    }
  } finally {
    stop.removeEventListener('abort', cancel);
    try { await reader.cancel(); } catch { /* The request already owns any read error. */ }
    reader.releaseLock();
  }
}

async function* inflateResponse(chunks: AsyncIterable<Buffer>) {
  const iterator = chunks[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) return;
  let prefix = first.value;
  if (prefix.length === 1) {
    const second = await iterator.next();
    if (!second.done) prefix = Buffer.concat([prefix, second.value]);
  }
  // RFC 9110 permits recipients to encounter raw deflate in the wild.
  // Detect the zlib wrapper before consuming the response stream.
  const zlib = prefix.length >= 2 && (prefix[0] & 0x0f) === 8 &&
    (prefix[0] >> 4) <= 7 && prefix.readUInt16BE(0) % 31 === 0;
  const input = Readable.from((async function* () {
    yield prefix;
    yield* { [Symbol.asyncIterator]: () => iterator };
  })(), { objectMode: false });
  const decoder = zlib ? createInflate() : createInflateRaw();
  pipeline(input, decoder, () => {});
  yield* decoder;
}

function responseFrom(incoming: IncomingMessage) {
  const status = incoming.statusCode!;
  const headers = new Headers();
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
  }
  if (status === 204 || status === 205 || status === 304) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  let body: Readable = incoming;
  // Apply encodings in reverse order. The caller bounds the decoded stream.
  for (const encoding of (headers.get('Content-Encoding') ?? '').toLowerCase().split(',').reverse()) {
    const type = encoding.trim();
    if (!type || type === 'identity') continue;
    if (type === 'deflate') {
      // A cancelled response reader destroys the decoder. Keep that error owned by the pipeline.
      body = pipeline(body, inflateResponse, new PassThrough(), () => {});
      continue;
    }
    const decoder = type === 'gzip' || type === 'x-gzip' ? createGunzip() :
      type === 'br' ? createBrotliDecompress() : undefined;
    if (!decoder) break;
    pipeline(body, decoder, () => {});
    body = decoder;
  }
  const stream = Readable.toWeb(body, {
    strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength },
  }) as ReadableStream<Uint8Array<ArrayBuffer>>;
  return new Response(stream, { status, headers });
}

export class WriteConnectionError extends Error {
  constructor(readonly diagnostic: string) { super(diagnostic); }
}

function connectionFailure(error: NodeJS.ErrnoException): Error {
  const code = error.code;
  if (code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) {
    if (error.syscall === 'getaddrinfo') return new WriteConnectionError('dns/' + code);
    if (error.syscall === 'connect') return new WriteConnectionError('connect/' + code);
  }
  return error;
}

/** One SDK-owned write. Node handles HTTP framing, TLS and connection errors. */
export function requestWrite(url: string, init: RequestInit, headers: Headers, signal: AbortSignal): Promise<Response> {
  const method = init.method;
  const body = init.body instanceof FormData ? multipart(init.body, headers) :
    typeof init.body === 'string' ? new Blob([init.body]) : undefined;
  headers.set('Content-Length', String(body?.size ?? 0));
  headers.set('Accept-Encoding', 'gzip, deflate, br');
  // A final response can arrive while the request is still incomplete.
  headers.set('Connection', 'close');

  const request = url.startsWith('https:') ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const sending = new AbortController();
    const req = request(url, { method, headers: Object.fromEntries(headers), signal }, incoming => {
      sending.abort();
      if (!req.writableEnded) req.end();
      try { resolve(responseFrom(incoming)); }
      catch (error) { incoming.destroy(); reject(error); }
    });
    req.on('error', error => { sending.abort(); reject(connectionFailure(error)); });
    req.on('upgrade', (_incoming, socket) => {
      socket.destroy();
      sending.abort();
      reject(new Error('Unexpected HTTP upgrade.'));
    });
    if (!body) { req.end(); return; }
    void send(req, body, sending.signal).then(
      () => { if (!req.writableEnded && !req.destroyed) req.end(); },
      error => { if (!sending.signal.aborted) req.destroy(error as Error); },
    );
  });
}
