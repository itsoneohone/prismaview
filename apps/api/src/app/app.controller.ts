import { readFileSync } from 'fs';
import { join } from 'path';
import { Controller, Get, Render } from '@nestjs/common';
import { PublicRoute } from 'src/auth/decorators';

// Read the name and version from apps/api/package.json once, when the module
// loads. The file is two folders above this one both in src/app and in the
// compiled dist/app, so it is not imported (which would put it in the build).
const { name: appName, version: appVersion } = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
) as { name: string; version: string };

@PublicRoute()
@Controller()
export class AppController {
  @Render('index')
  @Get()
  orderList() {
    return {
      message: 'Welcome to the app!',
    };
  }

  @Get('/status')
  getStatus() {
    return {
      name: appName,
      version: appVersion,
    };
  }
}
