import { performance } from 'node:perf_hooks';

const windowMs = 15 * 60 * 1000;
const capacity = 4096;

function dimension(limit) {
  const entries = new Map();
  return {
    wait(key, now) {
      // Map order tracks the most recent admission. No timer or live-entry eviction is needed.
      for (const [oldestKey, times] of entries) {
        if (now - times.at(-1) < windowMs) break;
        entries.delete(oldestKey);
      }
      const times = entries.get(key);
      if (times) {
        while (times.length && now - times[0] >= windowMs) times.shift();
        return times.length >= limit ? times[0] + windowMs - now : 0;
      }
      if (entries.size < capacity) return 0;
      return entries.values().next().value.at(-1) + windowMs - now;
    },
    admit(key, now) {
      const times = entries.get(key) ?? [];
      times.push(now);
      entries.delete(key);
      entries.set(key, times);
    },
  };
}

export function createLoginRateLimiter(now = () => performance.now()) {
  const accounts = dimension(5);
  const sources = dimension(30);
  return (email, ip) => {
    const observed = now();
    const wait = Math.max(accounts.wait(email, observed), sources.wait(ip, observed));
    if (wait > 0) return Math.ceil(wait / 1000);
    accounts.admit(email, observed);
    sources.admit(ip, observed);
    return 0;
  };
}
