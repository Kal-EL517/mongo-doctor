// Runs target database work one job at a time.
let tail: Promise<unknown> = Promise.resolve();

export const oneAtATime = <T>(job: () => Promise<T>): Promise<T> => {
  const result = tail.then(job);
  tail = result.catch(() => {});
  return result;
};
