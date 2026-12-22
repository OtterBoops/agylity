/** A wait that must never outlive the shutdown budget. */
export const settleWithin = async (promise: Promise<unknown>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 5000);
    timer.unref?.();
  });
  try {
    await Promise.race([promise.catch(() => undefined), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** A probe writing to SQLite must finish before the connection closes; the wait is bounded. */
export const settleInFlight = async (pending: Array<Promise<unknown> | null>): Promise<void> => {
  const active = pending.filter((promise): promise is Promise<unknown> => promise !== null);
  if (active.length === 0) return;

  await settleWithin(Promise.all(active.map((promise) => promise.catch(() => undefined))));
};
