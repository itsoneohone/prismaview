import { CacheInterceptor } from '@nestjs/cache-manager';
import { ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { buildPVCacheKey, getPVUserCacheGeneration } from '@/shared/cache';

@Injectable()
export class PVCacheInterceptor extends CacheInterceptor {
  private readonly logger = new Logger(PVCacheInterceptor.name);

  async trackBy(context: ExecutionContext): Promise<string | undefined> {
    const request = context.switchToHttp().getRequest();

    // Get the default cache key (URL + Query Params)
    const defaultCacheKey = await super.trackBy(context);

    // Get the user ID from the request
    const userId = request.user?.id;

    // No default key (e.g. not a GET request) means the request is not cached: return
    // undefined, with a user and without one.
    if (!userId || !defaultCacheKey) {
      return buildPVCacheKey(userId, defaultCacheKey);
    }

    // Put the user ID and the generation of the user's cached route in the key, so clearing
    // the route (a new generation) also leaves behind what requests in flight store later.
    // The generation belongs to the route that matched (e.g. `/access-key`), not to the URL
    // as the client spelled it (`/access-key/`, `/Access-Key`), so clearing the route clears
    // every spelling. Without a matched route, the path of the URL is used.
    const routePath: unknown = request.route?.path;
    try {
      const generation = await getPVUserCacheGeneration(
        this.cacheManager,
        userId,
        typeof routePath === 'string' && routePath
          ? routePath
          : defaultCacheKey,
      );
      return buildPVCacheKey(userId, defaultCacheKey, generation);
    } catch (err) {
      // Without the generation the request is not cached
      this.logger.error(
        `Could not read the cache generation of "${defaultCacheKey}"`,
        err instanceof Error ? err.stack : err,
      );
      return undefined;
    }
  }
}
