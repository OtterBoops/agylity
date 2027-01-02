import { MAX_REQUEST_BODY_BYTES } from '../shared/contracts.js';
import type http from 'node:http';

const MAX_BODY_BYTES = MAX_REQUEST_BODY_BYTES;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;

  constructor(message = 'Request body exceeds maximum allowed size of 65536 bytes') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export const STANDARD_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

export const sendJson = (
  res: http.ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {}
): void => {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    ...STANDARD_SECURITY_HEADERS,
    ...headers,
  });
  res.end(JSON.stringify(data));
};

export const safeDecodeSegment = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

export const extractBearerToken = (authHeader: string | undefined): string | undefined => {
  if (!authHeader || authHeader.slice(0, 6).toLowerCase() !== 'bearer') {
    return undefined;
  }
  const rest = authHeader.slice(6);
  const trimmedStart = rest.trimStart();
  if (trimmedStart.length === rest.length) {
    return undefined;
  }
  const token = trimmedStart.trimEnd();
  return token ? token : undefined;
};

export const methodNotAllowed = (res: http.ServerResponse): void => {
  sendJson(res, 405, { error: 'Method Not Allowed' });
};

export const sendPayloadTooLarge = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  message = 'Request body exceeds maximum allowed size of 65536 bytes'
): void => {
  if (res.headersSent) return;

  res.writeHead(413, {
    'Content-Type': 'application/json',
    Connection: 'close',
  });

  const payload = JSON.stringify({
    error: 'Payload Too Large',
    message,
  });

  res.write(payload);

  if (req.readableEnded || req.complete) {
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return;
  }

  let cleanupCalled = false;
  let timer: NodeJS.Timeout | undefined;

  const cleanup = () => {
    if (cleanupCalled) return;
    cleanupCalled = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    req.off('data', onData);
    req.off('end', onEnd);
    req.off('error', onError);
    req.off('close', onClose);
    res.off('close', onClose);
    res.off('finish', onClose);
  };

  const safeEnd = (destroySocket = false) => {
    cleanup();
    try {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch {}
    if (destroySocket) {
      try {
        req.destroy();
      } catch {}
    }
  };

  const onData = () => {
    // Discard incoming chunks to drain the socket receive buffer
  };

  const onEnd = () => {
    safeEnd(false);
  };

  const onClose = () => {
    safeEnd(false);
  };

  const onError = () => {
    safeEnd(false);
  };

  timer = setTimeout(() => {
    safeEnd(true);
  }, 3000);
  timer.unref();

  req.on('data', onData);
  req.on('end', onEnd);
  req.on('error', onError);
  req.on('close', onClose);
  res.once('close', onClose);
  res.once('finish', onClose);

  req.resume();
};

export const readBody = async (
  req: http.IncomingMessage,
  res?: http.ServerResponse,
  maxBytes: number = MAX_BODY_BYTES
): Promise<string> => {
  if (req.readableEnded) {
    return '';
  }
  if (req.destroyed) {
    throw new Error('Cannot read body from destroyed request');
  }

  return new Promise<string>((resolve, reject) => {
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let exceeded = false;

    const onData = (chunk: Buffer | string) => {
      if (exceeded) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;

      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        cleanup();
        const msg = `Request body exceeds maximum allowed size of ${maxBytes} bytes`;
        if (res && !res.headersSent) {
          sendPayloadTooLarge(req, res, msg);
        }
        reject(new PayloadTooLargeError(msg));
        return;
      }

      chunks.push(buf);
    };

    const onEnd = () => {
      if (exceeded) return;
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };

    const onError = (err: Error) => {
      if (exceeded) return;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (exceeded) return;
      cleanup();
      if (!req.complete && !req.readableEnded) {
        reject(new Error('Request closed before body was fully received'));
      }
    };

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
};

type EmptyBodyPolicy = 'reject' | 'allow' | 'malformed';

interface ReadJsonBodyOptions {
  emptyBody?: EmptyBodyPolicy;
  emptyBodyValue?: unknown;
}

type ReadJsonBodyResult = { ok: true; body: unknown } | { ok: false };

const rejectEmptyBody = (res: http.ServerResponse): ReadJsonBodyResult => {
  sendJson(res, 400, { error: 'Request body cannot be empty' });
  return { ok: false };
};

const rejectMalformedJson = (res: http.ServerResponse): ReadJsonBodyResult => {
  sendJson(res, 400, { error: 'Malformed JSON payload' });
  return { ok: false };
};

export const readJsonBody = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: ReadJsonBodyOptions = {}
): Promise<ReadJsonBodyResult> => {
  const { emptyBody = 'reject', emptyBodyValue = {} } = options;
  const raw = await readBody(req, res);

  if (!raw.trim()) {
    if (emptyBody === 'allow') return { ok: true, body: emptyBodyValue };
    if (emptyBody === 'malformed') return rejectMalformedJson(res);
    return rejectEmptyBody(res);
  }

  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return rejectMalformedJson(res);
  }
};

export const readJsonObject = async (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: ReadJsonBodyOptions & { allowedKeys?: readonly string[]; objectError?: string } = {}
): Promise<Record<string, unknown> | null> => {
  const parsed = await readJsonBody(req, res, options);
  if (!parsed.ok) return null;
  if (!parsed.body || typeof parsed.body !== 'object' || Array.isArray(parsed.body)) {
    sendJson(res, 400, { error: options.objectError ?? 'Request body must be a JSON object' });
    return null;
  }
  const record = parsed.body as Record<string, unknown>;
  if (options.allowedKeys) {
    const unknown = Object.keys(record).filter((key) => !options.allowedKeys!.includes(key));
    if (unknown.length > 0) {
      sendJson(res, 400, { error: `Unknown field(s): ${unknown.join(', ')}` });
      return null;
    }
  }
  return record;
};

export const extractPathParam = (
  pathname: string,
  pattern: RegExp,
  res: http.ServerResponse,
  paramName: string
): string | null => {
  const raw = pattern.exec(pathname)?.[1];
  const value = raw ? (safeDecodeSegment(raw) ?? '').trim() : '';
  if (!value) {
    sendJson(res, 400, { error: `${paramName} is required` });
    return null;
  }
  return value;
};

export const toStringOrUndefined = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

export const toTrimmedStringOrUndefined = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export const isOriginConflictCode = (code?: string): boolean => code === 'ORIGIN_NOT_DISPATCHABLE';

export const dispatchRefusalStatus = (code?: string): number =>
  isOriginConflictCode(code) || code === 'task_not_terminal' || code === 'retry_in_progress'
    ? 409
    : 400;

export const toStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : undefined;

export const toFiniteNumberOrUndefined = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
