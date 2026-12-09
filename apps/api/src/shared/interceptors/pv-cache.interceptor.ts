import { CacheInterceptor } from '@nestjs/cache-manager';
import { ExecutionContext, Injectable } from '@nestjs/common';

@Injectable()
export class PVCacheInterceptor extends CacheInterceptor {
  async trackBy(context: ExecutionContext): Promise<string | undefined | null> {
    const request = context.switchToHttp().getRequest();

    // Get the default cache key (URL + Query Params)
    const defaultCacheKey = await super.trackBy(context);

    // Get the user ID from the request
    const userId = request.user?.id;

    // If user ID exists, append it to the cache key
    return userId ? `user-${userId}:${defaultCacheKey}` : defaultCacheKey;
  }
}
