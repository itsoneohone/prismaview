import * as argon from 'argon2';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { AuthDto } from './dto';
import { PrismaService } from '../prisma/prisma.service';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserService } from 'src/user/user.service';
import { CreateUserDto } from 'src/user/dto';

@Injectable()
export class AuthService {
  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private userService: UserService,
    private config: ConfigService,
  ) {}

  /**
   * Sign a jwt token for a user.
   *
   * The token expires in 60minutes.
   *
   * @param userId
   * @param email
   * @param role
   * @returns
   */
  private async signJwtToken(userId: number, email: string, role: string) {
    const payload = {
      sub: userId,
      email,
      role,
    };
    const jwtSignOptions: JwtSignOptions = {
      expiresIn: this.config.get('JWT_EXPIRES_IN'),
      secret: this.config.get('JWT_SECRET'),
    };
    const accessToken = await this.jwt.signAsync(payload, jwtSignOptions);

    return {
      access_token: accessToken,
    };
  }

  /**
   * Create a new user and return a jwt access token
   *
   * @param dto AuthDto
   * @returns
   */
  async jwtSignup(dto: AuthDto) {
    const hash = await argon.hash(dto.password);

    const createUserDto: CreateUserDto = {
      email: dto.email,
      hash,
    };
    const user = await this.userService.createUser(createUserDto);

    return this.signJwtToken(user.id, user.email, user.role);
  }

  /**
   * Sign in the user and return a jwt access token
   *
   * @param dto AuthDto
   * @returns
   */
  async jwtSignin(dto: AuthDto) {
    // Check if the user exists
    const user = await this.prisma.user.findFirst({
      where: {
        email: dto.email,
      },
    });

    if (!user) {
      throw new ForbiddenException('Credentials incorrect');
    }

    // Verify the password
    const pswdMatches = await argon.verify(user.hash, dto.password);

    if (!pswdMatches) {
      throw new ForbiddenException('Credentials incorrect');
    }

    // Return the jwt access token
    return this.signJwtToken(user.id, user.email, user.role);
  }
}
