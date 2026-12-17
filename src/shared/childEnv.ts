// A child process must never inherit the host's own control-plane or runner credentials.
const CREDENTIAL_ENV_KEYS = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'RUNNER_TOKEN',
  'REGISTRATION_TOKEN',
  'RUNNER_SHARED_SECRET',
  'WEB_UI_AUTH_TOKEN',
  'AGYLITY_SECRET_KEY',
  'DISCORD_TOKEN',
  'NOTIFICATION_DESTINATIONS_JSON',
  'NOTIFICATION_WEBHOOK_URL',
  'WEBHOOK_SECRET',
  'WEBHOOK_CUSTOM_HEADERS',
  'ANTIGRAVITY_CSRF_TOKEN',
];

export const scrubCredentialEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const key of CREDENTIAL_ENV_KEYS) delete clean[key];
  return clean;
};
