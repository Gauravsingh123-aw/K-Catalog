import { Redis } from 'ioredis';
import { config } from './config';

export const redis = new Redis(config.REDIS_URL);

// Fixed-window counter: true once more than `max` hits land inside `windowSec`.
export async function hitLimit(key: string, max: number, windowSec: number): Promise<boolean> {
  const res = await redis.multi().incr(key).expire(key, windowSec, 'NX').exec();
  return Number(res?.[0]?.[1]) > max;
}
