import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Observable, lastValueFrom } from 'rxjs';
import { AccessKeyOwnerGuard } from '@access-key/guards';
import { PrismaService } from '@prismaModule/prisma.service';

describe('AccessKeyOwnerGuard', () => {
  const user = { id: 42 };
  const storedKey = {
    id: 7,
    name: 'my key',
    key: 'the-key',
    secret: 'the-encrypted-secret',
    exchange: 'KRAKEN',
    userId: user.id,
    isDeleted: false,
  };

  // A stand-in for Prisma that applies the guard's `select` to the stored row
  const findFirst = jest.fn(async (args: { select: Record<string, boolean> }) =>
    Object.fromEntries(
      Object.entries(storedKey).filter(([field]) => args.select[field]),
    ),
  );
  const prisma = { accessKey: { findFirst } } as unknown as PrismaService;
  const guard = new AccessKeyOwnerGuard(prisma);

  const contextFor = (request: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({ getRequest: () => request }),
    }) as unknown as ExecutionContext;

  const run = (request: Record<string, unknown>) =>
    lastValueFrom(
      guard.canActivate(contextFor(request)) as Observable<boolean>,
    );

  beforeEach(() => {
    findFirst.mockClear();
  });

  it("puts the key on the request with the key's user id", async () => {
    const request: Record<string, unknown> = {
      user,
      body: { accessKeyId: String(storedKey.id) },
    };

    await expect(run(request)).resolves.toBe(true);

    // The exchange client is built from this object: it needs the real user id
    expect(request.accessKey).toMatchObject({
      id: storedKey.id,
      userId: user.id,
    });
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: user.id, id: storedKey.id, isDeleted: false },
      }),
    );
  });

  it('refuses a key it cannot find', async () => {
    findFirst.mockResolvedValueOnce(null);

    await expect(
      run({ user, body: { accessKeyId: '999' } }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
