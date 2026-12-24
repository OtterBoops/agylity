const MAX_TIMEOUT_MS = 2_147_483_647;

// Node's setTimeout/setInterval overflow above 2^31-1 ms and fire immediately, so clamp delays.
export const clampTimerDelayMs = (delayMs: number): number => Math.min(delayMs, MAX_TIMEOUT_MS);
