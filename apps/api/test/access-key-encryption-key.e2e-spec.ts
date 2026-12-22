import { Test } from '@nestjs/testing';
import { CommandFactory } from 'nest-commander';
import { appMetadata } from '@app/app.module';
import { AppClientModule } from '@app/app.client.module';
import { ACCESS_KEY_ENCRYPTION_KEY } from '@access-key/secret-cipher';

// The app (AppModule) and the command-line entry (AppClientModule through nest-commander, as
// src/cli.ts starts it) refuse to start without a valid ACCESS_KEY_ENCRYPTION_KEY. The variable
// is changed for each test and put back afterwards.
describe('ACCESS_KEY_ENCRYPTION_KEY at start', () => {
  const original = process.env[ACCESS_KEY_ENCRYPTION_KEY];

  afterEach(() => {
    if (original === undefined) {
      delete process.env[ACCESS_KEY_ENCRYPTION_KEY];
    } else {
      process.env[ACCESS_KEY_ENCRYPTION_KEY] = original;
    }
  });

  // Both are built the way their entry builds them. abortOnError is off so a failed start
  // rejects instead of ending the test process.
  const modules: [string, () => Promise<{ close(): Promise<void> }>][] = [
    ['the app module', () => Test.createTestingModule(appMetadata).compile()],
    [
      'the command-line module',
      () =>
        CommandFactory.createWithoutRunning(AppClientModule, {
          logger: false,
          abortOnError: false,
        }),
    ],
  ];

  const values: [string, string | undefined][] = [
    ['missing', undefined],
    ['empty', ''],
    ['not 32 bytes', Buffer.alloc(16, 1).toString('base64')],
    ['not base64', '!'.repeat(44)],
  ];

  describe.each(modules)('%s', (_, build) => {
    it.each(values)('does not start when the key is %s', async (__, value) => {
      if (value === undefined) {
        delete process.env[ACCESS_KEY_ENCRYPTION_KEY];
      } else {
        process.env[ACCESS_KEY_ENCRYPTION_KEY] = value;
      }

      const error = await build().then(
        async (module) => {
          await module.close();
          return undefined;
        },
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(ACCESS_KEY_ENCRYPTION_KEY);
      expect(message).toContain('openssl rand -base64 32');
      if (value) {
        expect(message).not.toContain(value);
      }
    });

    it('starts with a valid key', async () => {
      process.env[ACCESS_KEY_ENCRYPTION_KEY] = Buffer.alloc(32, 3).toString(
        'base64',
      );

      const module = await build();
      expect(module).toBeDefined();
      await module.close();
    });
  });
});
