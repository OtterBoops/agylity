import type { NotificationDestination } from './contracts.js';

export const DUPLICATE_DISCORD_CLIENT_MESSAGE =
  'Two enabled Discord destinations share the same client ID. Running the same bot twice races its slash commands.';

export const DUPLICATE_DISCORD_TOKEN_MESSAGE =
  'Two enabled Discord destinations share the same bot token. Running the same bot twice races its slash commands.';

const SECRET_MASKS = new Set(['••••••••', '********']);

const comparableValue = (value: unknown): string => {
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '' || SECRET_MASKS.has(text) ? '' : text;
};

// Two processes on one bot each delete and re-register its slash commands, so the race is real.
export const duplicateDiscordBotError = (
  destinations: readonly NotificationDestination[]
): string | null => {
  const clientIds = new Set<string>();
  const tokens = new Set<string>();
  for (const destination of destinations) {
    if (destination.type !== 'discord' || destination.enabled === false) continue;
    const clientId = comparableValue(destination.config.clientId);
    if (clientId !== '') {
      if (clientIds.has(clientId)) return DUPLICATE_DISCORD_CLIENT_MESSAGE;
      clientIds.add(clientId);
    }
    const token = comparableValue(destination.config.token);
    if (token !== '') {
      if (tokens.has(token)) return DUPLICATE_DISCORD_TOKEN_MESSAGE;
      tokens.add(token);
    }
  }
  return null;
};
