import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ExecutionContext } from '@nestjs/common';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PVCacheInterceptor } from '@/shared/interceptors';

type FakeRequest = {
  method: string;
  url: string;
  user?: { id: number };
};

/** In-memory stand-in for the cache manager: no Redis needed */
function createCacheManager() {
  const store = new Map<string, unknown>();
  return {
    get: jest.fn(async (key: string) => store.get(key)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    mdel: jest.fn(async (keys: string[]) => {
      keys.forEach((key) => store.delete(key));
    }),
  };
}

/** Stand-in for the HTTP adapter the library reads the method and URL from */
const httpAdapter = {
  getRequestMethod: (request: FakeRequest) => request.method,
  getRequestUrl: (request: FakeRequest) => request.url,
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

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        PVCacheInterceptor,
        Reflector,
        { provide: CACHE_MANAGER, useValue: createCacheManager() },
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
});
