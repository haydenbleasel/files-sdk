/**
 * Run tasks one at a time per key, in the order they were asked for. Tasks for
 * different keys don't wait for each other.
 */
export const createKeyedQueue = () => {
  const latest = new Map<string, Promise<unknown>>();

  return async <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = latest.get(key);

    const run = async (): Promise<T> => {
      try {
        await previous;
      } catch {
        // The previous task's failure is its own to report. This one only
        // waits for it to finish.
      }

      return await task();
    };

    const current = run();
    latest.set(key, current);

    try {
      return await current;
    } finally {
      if (latest.get(key) === current) {
        latest.delete(key);
      }
    }
  };
};
