/**
 * Failure classification shared by the MissionControl reconcilers.
 *
 * A write has exactly two kinds of outcome the client can be sure about: MissionControl refused it (definitive denial,
 * nothing was applied) or MissionControl acknowledged it with a verified response. Everything else (timeout, dropped
 * connection, 5xx, truncated or unverifiable body) is UNCERTAIN: the write may or may not have been applied. Uncertain writes
 * are never assumed either way; they are resolved by reading MissionControl's state, and only then retried.
 */
export const isDefinitiveDenial = (error: unknown): boolean =>
  error instanceof Error && ['ENTERPRISE_COMMAND_DENIED', 'MISSIONCONTROL_COMMAND_DENIED', 'MISSIONCONTROL_CONTROL_DENIED', 'MISSIONCONTROL_CONTROL_ONLY'].includes(error.message);

export const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
export const backoffMs = (attempt: number) => Math.min(250 * 2 ** attempt, 2000);

/** Read operations are idempotent: retry anything except a definitive denial, a bounded number of times, then rethrow the last error. */
export async function retryRead<T>(read: () => Promise<T>, attempts: number, sleep: (ms: number) => Promise<void>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await read(); } catch (error) {
      if (isDefinitiveDenial(error)) throw error;
      last = error;
      if (attempt + 1 < attempts) await sleep(backoffMs(attempt));
    }
  }
  throw last;
}

/** One in-flight promise per key: concurrent callers in this process share a single flight. */
export class SingleFlight<T> {
  private flights = new Map<string, Promise<T>>();
  run(key: string, start: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing) return existing;
    const flight = start().finally(() => this.flights.delete(key));
    this.flights.set(key, flight);
    return flight;
  }
}
