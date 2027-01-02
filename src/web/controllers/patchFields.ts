// Shared JSON-body validation for the controllers: the backlog and routine routes accept the same
// text and boolean fields, so one route may not silently widen what the other rejects.

const TEXT_FIELDS = ['title', 'prompt', 'repositoryId'] as const;

export const isPlainJsonObject = (value: unknown): boolean =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const validateTextFieldPatch = (body: unknown): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  for (const field of TEXT_FIELDS) {
    if (!(field in record)) continue;
    const value = record[field];
    if (typeof value !== 'string' || value.trim() === '') {
      return `${field} must be a non-empty string`;
    }
  }
  return undefined;
};

export const validateBooleanFields = (
  body: unknown,
  fields: readonly string[]
): string | undefined => {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  for (const field of fields) {
    if (!(field in record) || record[field] === undefined) continue;
    if (typeof record[field] !== 'boolean') {
      return `${field} must be a boolean`;
    }
  }
  return undefined;
};
