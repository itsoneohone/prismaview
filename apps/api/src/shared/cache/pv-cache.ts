import { Cache } from 'cache-manager';

type UserId = number | string | undefined | null;

/** Prefix of the cache entries that list a user's cached keys for one route */
export const PV_CACHE_INDEX_PREFIX = 'pv-cache-index';

/**
 * Build the cache key PVCacheInterceptor uses for a request. This is the only place the key
 * format is defined: the interceptor and the code that clears cached entries both use it.
 *
 * @param userId - The ID of the signed-in user, if any
 * @param url - The default cache key of the request (URL + query string)
 * @returns `user-<userId>:<url>` for a signed-in user, else the URL unchanged; `undefined` when
 * there is no URL (the request is not cached), with a user and without one
 */
export function buildPVCacheKey(userId: UserId, url: string): string;
export function buildPVCacheKey(
  userId: UserId,
  url: string | undefined | null,
): string | undefined;
export function buildPVCacheKey(
  userId: UserId,
  url: string | undefined | null,
): string | undefined {
  if (!url) {
    return undefined;
  }

  return userId ? `user-${userId}:${url}` : url;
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
 * Build the key of the entry that lists every cache key of a user for one route path. A route
 * may be cached under several keys (one per query string, e.g. one per page).
 *
 * @param userId - The ID of the user
 * @param path - The route path, without query string, e.g. `/access-key`
 */
export function buildPVCacheIndexKey(userId: UserId, path: string): string {
  return `${PV_CACHE_INDEX_PREFIX}:${buildPVCacheKey(userId, path)}`;
}

/**
 * Whether a cache key belongs to the given user and route path (any query string)
 */
function isUserPathCacheKey(userId: UserId, path: string, key: unknown) {
  const base = buildPVCacheKey(userId, path);
  return (
    typeof key === 'string' && (key === base || key.startsWith(`${base}?`))
  );
}

/**
 * Record a user's cache key in the index of its route path, so it can be cleared later
 *
 * @param cache - The cache manager
 * @param userId - The ID of the user
 * @param url - The request URL (default cache key)
 */
export async function trackPVUserCacheKey(
  cache: Cache,
  userId: UserId,
  url: string,
): Promise<void> {
  if (!userId) {
    return;
  }

  const path = getPVCachePath(url);
  const key = buildPVCacheKey(userId, url);
  const indexKey = buildPVCacheIndexKey(userId, path);
  const keys = (await cache.get<string[]>(indexKey)) ?? [];

  if (!keys.includes(key)) {
    await cache.set(indexKey, [...keys, key]);
  }
}

/**
 * Clear every cached entry of one user for one route path, whatever the query string, and the
 * index of those entries. Entries of other users and other routes are not touched.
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

  const indexKey = buildPVCacheIndexKey(userId, path);
  const trackedKeys = (await cache.get<string[]>(indexKey)) ?? [];
  const keys = new Set<string>([buildPVCacheKey(userId, path)]);

  for (const key of trackedKeys) {
    if (isUserPathCacheKey(userId, path, key)) {
      keys.add(key);
    }
  }

  await cache.mdel([...keys, indexKey]);
}
