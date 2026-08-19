import { Redis } from "ioredis";
import { env } from "./env.js";

/**
 * Single Redis connection factory for BullMQ. BullMQ wants
 * maxRetriesPerRequest: null on the connection it manages queues with.
 */
export function createRedisConnection() {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}
