/**
 * A FIFO queue that runs one member at a time, in call order.
 *
 * The adapter's write path is several awaits long (log append, watermark read,
 * component write), so two appends that interleave can commit their rows out of
 * log order (#1063). This makes each of those sequences a single member: a
 * member starts only after the previous one settled, and it sees the stores as
 * its predecessor left them.
 */
export interface WriteQueue {
  <T>(run: () => Promise<T>): Promise<T>;
}

/**
 * A member's rejection reaches its own caller and the queue carries on: the
 * tail never rejects, so one failed write cannot block the writes behind it.
 * The cost of that isolation is that a caller which drops the member's promise
 * gets no `unhandledRejection` to notice it by.
 */
export const createWriteQueue = (): WriteQueue => {
  let tail: Promise<unknown> = Promise.resolve();

  return <T>(run: () => Promise<T>): Promise<T> => {
    const settled = tail.then(() => run());
    tail = settled.then(
      () => undefined,
      () => undefined,
    );
    return settled;
  };
};
