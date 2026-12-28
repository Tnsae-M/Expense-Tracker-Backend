import rateLimit, {
  type IncrementResponse,
  type Options,
  type Store,
} from "express-rate-limit";
import { createUpstashRedisFromEnv } from "../config/cache";

export interface RateLimitRedisLike {
  incr(key: string): Promise<number>;
  pttl(key: string): Promise<number>;
  pexpire(key: string, milliseconds: number): Promise<number>;
  decr(key: string): Promise<number>;
  del(...keys: string[]): Promise<number>;
  eval?<T = unknown>(script: string, keys: string[], args: unknown[]): Promise<T>;
}

const INCREMENT_LUA = `
local c = redis.call('INCR', KEYS[1])
local t = redis.call('PTTL', KEYS[1])
if c == 1 or t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  t = tonumber(ARGV[1])
end
return {c, t}
`;

export class UpstashRateLimitStore implements Store {
  localKeys = false;
  private windowMs = 15 * 60 * 1000;

  constructor(
    private readonly redis: RateLimitRedisLike,
    public readonly prefix: string,
  ) {}

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  private fullKey(key: string): string {
    return `${this.prefix}${key}`;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const k = this.fullKey(key);
    if (typeof this.redis.eval === "function") {
      const [hits, ttl] = await this.redis.eval<[number, number]>(
        INCREMENT_LUA,
        [k],
        [this.windowMs],
      );
      return {
        totalHits: Number(hits),
        resetTime: new Date(Date.now() + Number(ttl)),
      };
    }

    const totalHits = await this.redis.incr(k);
    const ttlMs = await this.redis.pttl(k);

    let effectiveTtl = ttlMs;
    if (totalHits === 1 || ttlMs < 0) {
      await this.redis.pexpire(k, this.windowMs);
      effectiveTtl = this.windowMs;
    }

    return {
      totalHits,
      resetTime: new Date(Date.now() + effectiveTtl),
    };
  }

  async decrement(key: string): Promise<void> {
    await this.redis.decr(this.fullKey(key));
  }

  async resetKey(key: string): Promise<void> {
    await this.redis.del(this.fullKey(key));
  }
}

function makeStore(prefix: string): Store | undefined {
  const redis = createUpstashRedisFromEnv();
  return redis ? new UpstashRateLimitStore(redis, prefix) : undefined;
}

const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // limit each IP to 100 requests per windowMs
  message: "Too many requests from this IP, please try again after 15 minutes",
  passOnStoreError: true,
  validate: { xForwardedForHeader: false },
  store: makeStore("et:v1:rl:global:"),
});

const authReqLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  // skip: (req, res) => res.statusCode === 200,
  message:
    "Too many authentication requests. please try again after 15 minutes",
  legacyHeaders: false,
  standardHeaders: true,
  passOnStoreError: true,
  validate: { xForwardedForHeader: false },
  store: makeStore("et:v1:rl:auth:"),
});

export { globalLimiter, authReqLimiter };
