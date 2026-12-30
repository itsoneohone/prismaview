import { NestFactory } from '@nestjs/core';
import { AppModule } from '@app/app.module';
import { NestExpressApplication } from '@nestjs/platform-express';
import { setupPipes, setupHandlebars, setupMorgan } from '@app/app.config';
import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';

/**
 * Create a NestJs Express application
 */
async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger:
      process.env.NODE_ENV === 'production'
        ? ['error', 'warn', 'log']
        : ['error', 'warn', 'log', 'verbose', 'debug'],
  });

  // Get config service
  const configService = app.get(ConfigService);
  const logger = new Logger('Main application');

  // Set up HTTP request logging
  setupMorgan(app);

  // Set up pipes
  setupPipes(app);

  // Set up the Handlebars view engine
  setupHandlebars(app);

  // Start the HTTP server
  await app.listen(configService.get('APP_PORT'));
  logger.log(`Application is running on: ${await app.getUrl()}`);
}

bootstrap();
