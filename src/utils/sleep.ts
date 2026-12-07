export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class StepTimeoutError extends Error {}

/** Rejects with StepTimeoutError once `ms` pass. The raced promise is not
 * cancelled: whoever owns it (a page, a browser) must close it. */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new StepTimeoutError(`${label} did not return in ${ms / 1000}s`)),
          ms
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
