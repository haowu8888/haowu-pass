import { tooManyRequests } from './errors.js';

// 单进程内存限流：重启清零，只挡暴力尝试，不作为计费依据
export function createRateLimiter({ limit, windowMs, message, now = Date.now }) {
  const buckets = new Map();
  return {
    hit(key) {
      const t = now();
      if (buckets.size > 5000) {
        for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
      }
      const b = buckets.get(key);
      if (!b || b.resetAt <= t) {
        buckets.set(key, { count: 1, resetAt: t + windowMs });
        return;
      }
      if (b.count >= limit) throw tooManyRequests(message);
      b.count += 1;
    },
    reset(key) {
      buckets.delete(key);
    }
  };
}
