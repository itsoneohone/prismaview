import {
  INestApplication,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import { LogDefinition } from 'src/prisma/types';
import { parseBoolean } from '@shared/utils/parser';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  private logger = new Logger(PrismaService.name);
  private static readonly enableDbLogging = parseBoolean(
    process.env.ENABLE_DB_LOGGING,
  );
  constructor(config: ConfigService) {
    const loggingConfig: Array<LogDefinition> = PrismaService.enableDbLogging
      ? [
          { emit: 'event', level: 'query' },
          { emit: 'stdout', level: 'info' },
          { emit: 'stdout', level: 'warn' },
          { emit: 'stdout', level: 'error' },
        ]
      : [];

    // The pg driver has no connection timeout by default; Prisma 6 used 5 seconds.
    const adapter = new PrismaPg({
      connectionString: config.getOrThrow('DATABASE_URL'),
      connectionTimeoutMillis: 5_000,
    });

    super({
      adapter,
      log: [...loggingConfig],
      // errorFormat: 'colorless',
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();

    if (PrismaService.enableDbLogging) {
      (this.$on as any)('query', async (e: Prisma.QueryEvent) => {
        this.logger.debug('$on.query');
        this.logger.log(`Query: ${e.query}`);
        this.logger.log('Params: ' + e.params);
        this.logger.log('Duration: ' + e.duration + 'ms');

        this.logger.debug('---');
      });
    }
  }

  async enableShutdownHooks(app: INestApplication): Promise<void> {
    (this.$on as any)('beforeExit', async () => {
      await app.close();
    });
  }

  // Clean the test DB
  cleanDB() {
    return this.$transaction([
      this.user.deleteMany(),
      this.userSetting.deleteMany(),
      this.accessKey.deleteMany(),
      this.order.deleteMany(),
    ]);
  }
}
