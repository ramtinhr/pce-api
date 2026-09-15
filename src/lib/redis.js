import { Redis } from 'ioredis';

export function createRedis(redisConfig) {
  return new Redis({
    host: redisConfig.host,
    port: redisConfig.port,
    password: redisConfig.password,
    db: redisConfig.db,
    // A dashboard request should fail fast when Redis is down, not queue.
    maxRetriesPerRequest: 2,
    lazyConnect: false,
  });
}
