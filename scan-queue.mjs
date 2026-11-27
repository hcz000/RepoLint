export function createScanQueue(run, { maxQueued, maxSubscribers }) {
  const jobs = new Map();
  const waiting = [];
  let running = false;

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (waiting.length) {
        const job = waiting.shift();
        try {
          const result = await run(job.input);
          for (const subscriber of job.subscribers) subscriber.resolve(result);
        } catch (error) {
          for (const subscriber of job.subscribers) subscriber.reject(error);
        } finally {
          jobs.delete(job.key);
          job.subscribers.clear();
        }
      }
    } finally {
      running = false;
    }
  }

  function subscribe(key, input) {
    let job = jobs.get(key);
    if (!job) {
      if (waiting.length >= maxQueued) return null;
      job = { key, input, subscribers: new Set() };
      jobs.set(key, job);
      waiting.push(job);
    }
    if (job.subscribers.size >= maxSubscribers) return null;
    const subscriber = Promise.withResolvers();
    job.subscribers.add(subscriber);
    void drain();

    function cancel() {
      if (!job.subscribers.delete(subscriber)) return;
      subscriber.resolve(null);
      if (job.subscribers.size) return;
      const index = waiting.indexOf(job);
      if (index < 0) return;
      waiting.splice(index, 1);
      jobs.delete(key);
    }

    return { promise: subscriber.promise, cancel };
  }

  return { subscribe };
}
