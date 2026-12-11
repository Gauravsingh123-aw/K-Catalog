export class CircuitOpenError extends Error {
  override name = 'CircuitOpenError';
  constructor(public integration: string, public retryAt: Date) {
    super(`${integration} circuit open`);
  }
}

// One per integration, in memory per process.
// closed: calls pass; `threshold` outage failures in a row -> open.
// open: calls fail fast with CircuitOpenError until `cooldownMs` has passed.
// half-open: one probe call goes through; success closes, an outage failure re-opens.
// Errors for which isOutage() is false (e.g. a 4xx) prove the system is up: they reset the count.
export function circuitBreaker(integration: string, { threshold = 5, cooldownMs = 30_000 } = {}) {
  let failures = 0;
  let openUntil = 0;
  let probing = false;

  return {
    async run<T>(fn: () => Promise<T>, isOutage: (e: unknown) => boolean): Promise<T> {
      const isProbe = failures >= threshold;
      if (isProbe && (Date.now() < openUntil || probing)) {
        throw new CircuitOpenError(integration, new Date(Math.max(openUntil, Date.now() + 1000)));
      }
      probing ||= isProbe;
      try {
        const result = await fn();
        failures = 0;
        return result;
      } catch (e) {
        if (!isOutage(e)) failures = 0;
        else if (++failures >= threshold) openUntil = Date.now() + cooldownMs;
        throw e;
      } finally {
        if (isProbe) probing = false;
      }
    },
  };
}

export type CircuitBreaker = ReturnType<typeof circuitBreaker>;
