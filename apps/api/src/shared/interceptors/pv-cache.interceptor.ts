import { CacheInterceptor } from '@nestjs/cache-manager';
import { ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { buildPVCacheKey, trackPVUserCacheKey } from '@/shared/cache';

@Injectable()
export class PVCacheInterceptor extends CacheInterceptor {
  private readonly logger = new Logger(PVCacheInterceptor.name);

  async trackBy(context: ExecutionContext): Promise<string | undefined> {
    const request = context.switchToHttp().getRequest();

    // Get the default cache key (URL + Query Params)
    const defaultCacheKey = await super.trackBy(context);

    // Get the user ID from the request
    const userId = request.user?.id;

    // Record the user's key so it can be cleared when the user changes the resource
    if (userId && defaultCacheKey) {
      try {
        await trackPVUserCacheKey(this.cacheManager, userId, defaultCacheKey);
      } catch (err) {
        this.logger.error(
          `Could not record the cache key of "${defaultCacheKey}"`,
          err instanceof Error ? err.stack : err,
        );
      }
    }

    // If user ID exists, prepend it to the cache key. No default key (e.g. not a GET request)
    // means the request is not cached: return undefined, with a user and without one.
    return buildPVCacheKey(userId, defaultCacheKey);
  }
}
