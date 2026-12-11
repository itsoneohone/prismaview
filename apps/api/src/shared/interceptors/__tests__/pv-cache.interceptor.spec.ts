import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Cache } from 'cache-manager';
import { defer, lastValueFrom } from 'rxjs';
import { PVCacheInterceptor } from '@/shared/interceptors';
import { clearPVUserCache } from '@/shared/cache';

type FakeRequest = {
  method: string;
  url: string;
  user?: { id: number };
  /** The route that matched, as Express sets it after routing */
  route?: { path: string };
};

/**
 * In-memory stand-in for the cache manager: no Redis needed. A read answers after a turn of the
 * event loop, as a round trip to Redis does, so that concurrent requests interleave.
 */
function createCacheManager() {
  const store = new Map<string, unknown>();
  return {
    get: jest.fn(async (key: string) => {
      const value = store.get(key);
      await new Promise((resolve) => setTimeout(resolve, 0));
      return value;
    }),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    del: jest.fn(async (key: string) => store.delete(key)),
    mdel: jest.fn(async (keys: string[]) => {
      keys.forEach((key) => store.delete(key));
    }),
  };
}

/** Stand-in for the HTTP adapter the library reads the method and URL from */
const httpAdapter = {
  getRequestMethod: (request: FakeRequest) => request.method,
  getRequestUrl: (request: FakeRequest) => request.url,
  setHeader: () => undefined,
};

function createContext(request: FakeRequest): ExecutionContext {
  const handler = () => undefined;
  class Controller {}
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => Controller,
    getArgByIndex: (index: number) => (index === 0 ? request : undefined),
    getArgs: () => [request],
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => ({}),
      getNext: () => undefined,
    }),
  } as unknown as ExecutionContext;
}

describe('PVCacheInterceptor', () => {
  let interceptor: PVCacheInterceptor;
  let cacheManager: ReturnType<typeof createCacheManager>;

  beforeEach(async () => {
    cacheManager = createCacheManager();
    const module = await Test.createTestingModule({
      providers: [
        PVCacheInterceptor,
        Reflector,
        { provide: CACHE_MANAGER, useValue: cacheManager },
        { provide: HttpAdapterHost, useValue: { httpAdapter } },
      ],
    }).compile();

    interceptor = module.get(PVCacheInterceptor);
  });

  describe('trackBy()', () => {
    const url = '/access-key?limit=10&offset=0';

    it('gives two users two different keys for the same route', async () => {
      const keyOfUser1 = await interceptor.trackBy(
        createContext({ method: 'GET', url, user: { id: 1 } }),
      );
      const keyOfUser2 = await interceptor.trackBy(
        createContext({ method: 'GET', url, user: { id: 2 } }),
      );

      expect(typeof keyOfUser1).toBe('string');
      expect(typeof keyOfUser2).toBe('string');
      expect(keyOfUser1).not.toEqual(keyOfUser2);
    });

    it('gives a request with no user no user prefix', async () => {
      const key = await interceptor.trackBy(
        createContext({ method: 'GET', url }),
      );

      expect(key).toBe(url);
    });

    it('gives no key to a request the library declines (not a GET)', async () => {
      const keyWithUser = await interceptor.trackBy(
        createContext({ method: 'POST', url, user: { id: 1 } }),
      );
      const keyWithoutUser = await interceptor.trackBy(
        createContext({ method: 'POST', url }),
      );

      expect(keyWithUser).toBeUndefined();
      expect(keyWithoutUser).toBeUndefined();
    });
  });

  describe("clearing a user's cached route", () => {
    const userId = 1;
    const path = '/access-key';

    /**
     * Run one GET through the interceptor. `handle` stands for the route handler: it returns
     * the body the handler would send. Resolves with the body the client gets, after the
     * interceptor has stored it in the cache.
     */
    async function get(url: string, handle: () => Promise<unknown>) {
      const next: CallHandler = { handle: () => defer(handle) };
      const body = await lastValueFrom(
        await interceptor.intercept(
          createContext({
            method: 'GET',
            url,
            user: { id: userId },
            route: { path },
          }),
          next,
        ),
      );
      // The library stores the body in an async tap: let it finish
      await new Promise((resolve) => setTimeout(resolve, 0));
      return body;
    }

    const clear = () =>
      clearPVUserCache(cacheManager as unknown as Cache, userId, path);

    it('does not serve a list that a GET in flight during the clear stores afterwards', async () => {
      // The GET reads the old list, then a create clears the cache before the GET stores it
      await get(path, async () => {
        const oldList = 'old list';
        await clear();
        return oldList;
      });
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.any(String),
        'old list',
      );

      const body = await get(path, async () => 'new list');

      expect(body).toBe('new list');
    });

    it('clears every page, also pages first cached at the same time', async () => {
      const page1 = `${path}?limit=10&offset=0`;
      const page2 = `${path}?limit=10&offset=10`;

      // Two first-time GETs of two pages at once
      await Promise.all([
        get(page1, async () => 'old page 1'),
        get(page2, async () => 'old page 2'),
      ]);
      // Both pages are now cached (checked on the cache itself: another GET here could
      // repair what the two concurrent GETs did)
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.any(String),
        'old page 1',
      );
      expect(cacheManager.set).toHaveBeenCalledWith(
        expect.any(String),
        'old page 2',
      );

      await clear();

      expect(await get(page1, async () => 'new page 1')).toBe('new page 1');
      expect(await get(page2, async () => 'new page 2')).toBe('new page 2');
    });

    it.each(['/access-key/', '/Access-Key', '/Access-Key/?limit=10&offset=0'])(
      'clears the route also for a GET spelled %s',
      async (url) => {
        await get(url, async () => 'old list');
        expect(cacheManager.set).toHaveBeenCalledWith(
          expect.any(String),
          'old list',
        );

        await clear();

        expect(await get(url, async () => 'new list')).toBe('new list');
      },
    );

    it("leaves another user's cached route alone", async () => {
      const otherContext = () =>
        createContext({ method: 'GET', url: path, user: { id: 2 } });
      const otherKeyBefore = await interceptor.trackBy(otherContext());

      await clear();

      expect(await interceptor.trackBy(otherContext())).toBe(otherKeyBefore);
    });
  });
});
