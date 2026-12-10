import { ExchangeNameEnum } from '@/generated/prisma/client';
import { IsEnum, IsString } from 'class-validator';

export class CreateAccessKeyDto {
  @IsString()
  name: string;

  @IsString()
  key: string;

  @IsString()
  secret: string;

  @IsEnum(ExchangeNameEnum)
  exchange: ExchangeNameEnum;
}
