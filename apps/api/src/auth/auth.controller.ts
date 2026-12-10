import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Res,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { AuthDto } from './dto';
import { PublicRoute } from './decorators';
import { Response } from 'express';

@PublicRoute()
@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Get('signin')
  signinForm(@Res() res: Response) {
    return res.render('auth/signin', {
      // layout: 'layouts/index',
      message: 'Sign in form',
    });
  }

  @Post('signup')
  async signup(@Body() dto: AuthDto) {
    return this.authService.jwtSignup(dto);
  }

  @HttpCode(HttpStatus.OK)
  @Post('signin')
  async signin(@Body() dto: AuthDto) {
    return this.authService.jwtSignin(dto);
  }
}
