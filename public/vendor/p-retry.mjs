export class AbortError extends Error {
  constructor(message) {
    if (message instanceof Error) {
      super(message.message);
      this.originalError = message;
      this.stack = message.stack;
    } else {
      super(message);
      this.originalError = this;
    }
    this.name = 'AbortError';
  }
}

export async function pRetry(input, options = {}) {
  const retries =
    typeof options.retries === 'number' && Number.isFinite(options.retries)
      ? Math.max(0, Math.trunc(options.retries))
      : 10;
  const factor =
    typeof options.factor === 'number' && Number.isFinite(options.factor)
      ? options.factor
      : 2;
  const minTimeout =
    typeof options.minTimeout === 'number' && Number.isFinite(options.minTimeout)
      ? Math.max(0, options.minTimeout)
      : 1000;
  const maxTimeout =
    typeof options.maxTimeout === 'number' && Number.isFinite(options.maxTimeout)
      ? Math.max(minTimeout, options.maxTimeout)
      : Infinity;
  const randomize = Boolean(options.randomize);
  const onFailedAttempt =
    typeof options.onFailedAttempt === 'function'
      ? options.onFailedAttempt
      : null;
  const signal = options.signal || null;

  const maxAttempts = retries + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new AbortError('Aborted');
    }

    try {
      return await input(attempt);
    } catch (err) {
      if (err instanceof AbortError) {
        throw err.originalError || err;
      }

      const retriesLeft = maxAttempts - attempt;
      if (onFailedAttempt) {
        const info = {
          error: err,
          attemptNumber: attempt,
          retriesLeft,
        };
        if (err && typeof err === 'object') {
          try {
            err.attemptNumber = attempt;
            err.retriesLeft = retriesLeft;
          } catch {}
        }
        await onFailedAttempt(info);
      }

      if (retriesLeft <= 0) {
        throw err;
      }

      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new AbortError('Aborted');
      }

      const randomFactor = randomize ? Math.random() + 1 : 1;
      const rawDelay = randomFactor * minTimeout * Math.pow(factor, attempt - 1);
      const delayMs = Math.min(Math.round(rawDelay), maxTimeout);

      if (delayMs > 0) {
        await new Promise((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new AbortError('Aborted')
            );
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener?.('abort', onAbort);
            resolve();
          }, delayMs);
          signal?.addEventListener?.('abort', onAbort, { once: true });
        });
      }
    }
  }
}

pRetry.AbortError = AbortError;
export default pRetry;
