import { randomUUID } from 'crypto';
import { Cache } from 'cache-manager';

type UserId = number | string | undefined | null;

/** Prefix of the cache entries that hold the generation of a user's cached route */
export const PV_CACHE_GENERATION_PREFIX = 'pv-cache-gen';

/**
 * Build the cache key PVCacheInterceptor uses for a request. This is the only place the key
 * format is defined: the interceptor and the code that clears cached entries both use it.
 *
 * @param userId - The ID of the signed-in user, if any
 * @param url - The default cache key of the request (URL + query string)
 * @param generation - The generation of the user's cached route (see getPVUserCacheGeneration)
 * @returns `user-<userId>:g<generation>:<url>` for a signed-in user (`user-<userId>:<url>` when
 * no generation is given), else the URL unchanged; `undefined` when there is no URL (the request
 * is not cached), with a user and without one
 */
export function buildPVCacheKey(
  userId: UserId,
  url: string,
  generation?: string,
): string;
export function buildPVCacheKey(
  userId: UserId,
  url: string | undefined | null,
  generation?: string,
): string | undefined;
export function buildPVCacheKey(
  userId: UserId,
  url: string | undefined | null,
  generation?: string,
): string | undefined {
  if (!url) {
    return undefined;
  }

  if (!userId) {
    return url;
  }

  return generation
    ? `user-${userId}:g${generation}:${url}`
    : `user-${userId}:${url}`;
}

/**
 * Get the path of a URL, without its query string
 *
 * @param url - The request URL, e.g. `/access-key?limit=10&offset=0`
 * @returns The path, e.g. `/access-key`
 */
export function getPVCachePath(url: string): string {
  return url.split('?')[0];
}

/**
 * Build the key of the entry that holds the generation of a user's cached route path. Every
 * cached page of that path (one per query string) has the generation in its key.
 *
 * @param userId - The ID of the user
 * @param path - The route path, without query string, e.g. `/access-key`
 */
export function buildPVCacheGenerationKey(
  userId: UserId,
  path: string,
): string {
  return `${PV_CACHE_GENERATION_PREFIX}:${buildPVCacheKey(userId, path)}`;
}

/**
 * Get the current generation of a user's cached route path, and start one if there is none.
 *
 * A request reads the generation before its handler reads the database, so whatever it stores
 * under that generation is at least as new as the generation. Clearing replaces the generation:
 * a request that was in flight then stores its response under the old one, which nobody reads.
 *
 * @param cache - The cache manager
 * @param userId - The ID of the user
 * @param url - The path of the route that matched (e.g. `/access-key`), or else the request
 * URL (default cache key); only its path is used
 */
export async function getPVUserCacheGeneration(
  cache: Cache,
  userId: UserId,
  url: string,
): Promise<string> {
  const generationKey = buildPVCacheGenerationKey(userId, getPVCachePath(url));
  const generation = await cache.get<string>(generationKey);
  if (generation) {
    return generation;
  }

  const newGeneration = randomUUID();
  await cache.set(generationKey, newGeneration);
  return newGeneration;
}

/**
 * Clear every cached entry of one user for one route path, whatever the query string, by
 * replacing the generation of that path. Entries under the old generation are no longer read
 * and expire with their TTL. Entries of other users and other routes are not touched.
 *
 * @param cache - The cache manager
 * @param userId - The ID of the user
 * @param path - The route path, without query string, e.g. `/access-key`
 */
export async function clearPVUserCache(
  cache: Cache,
  userId: UserId,
  path: string,
): Promise<void> {
  if (!userId) {
    return;
  }

  await cache.set(buildPVCacheGenerationKey(userId, path), randomUUID());
}
