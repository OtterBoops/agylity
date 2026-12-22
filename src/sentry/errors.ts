export class LanguageServerError extends Error {
  public readonly code: string;
  public readonly cause?: unknown;

  constructor(message: string, code: string = 'LANGUAGE_SERVER_ERROR', cause?: unknown) {
    super(message);
    this.name = 'LanguageServerError';
    this.code = code;
    this.cause = cause;
  }
}

export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const streamText = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return '';
};

const errorText = (err: unknown): string => {
  const record = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
  const message =
    err instanceof Error ? err.message : streamText(record?.message) || errorMessage(err);
  return [message, streamText(record?.stderr), streamText(record?.stdout)].join('\n').toLowerCase();
};

export const isConnectionRefused = (err: unknown): boolean => {
  if (!err) return false;
  const msg = errorText(err);
  return (
    msg.includes('econnrefused') ||
    msg.includes('ehostunreach') ||
    msg.includes('enotfound') ||
    msg.includes('connection refused') ||
    msg.includes('failed due to a network error')
  );
};

export const isCliAuthFailure = (err: unknown): boolean => {
  if (!err) return false;
  const msg = errorText(err);
  return (
    msg.includes('please sign in') ||
    msg.includes('launch the cli without arguments to sign in') ||
    msg.includes('not signed in') ||
    msg.includes('not logged in') ||
    msg.includes('unauthenticated') ||
    msg.includes('auth login')
  );
};

export const extractCliJsonPayload = (stdout: string): unknown => {
  const trimmed = stdout.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new SyntaxError('No valid JSON object found in CLI output');
  }
};

export const parseLoopbackPort = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined;
};
