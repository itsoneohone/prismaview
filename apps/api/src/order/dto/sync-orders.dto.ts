import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsInt, ValidateIf } from 'class-validator';
import { SyncMode } from '@lib/exchange/exchange.base';

// A date is checked when it is sent, and is required by a RANGE sync
const checkDate = (field: 'startDate' | 'endDate') => (dto: SyncOrdersDto) =>
  dto.syncMode === SyncMode.RANGE ||
  (dto[field] !== undefined && dto[field] !== null);

export class SyncOrdersDto {
  // Also read, before this DTO is validated, by AccessKeyOwnerGuard
  @Type(() => Number)
  @IsInt()
  accessKeyId: number;

  @IsEnum(SyncMode)
  syncMode: SyncMode;

  @ValidateIf(checkDate('startDate'))
  @IsDateString()
  startDate?: string;

  @ValidateIf(checkDate('endDate'))
  @IsDateString()
  endDate?: string;
}
