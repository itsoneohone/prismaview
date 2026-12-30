import { Module } from '@nestjs/common';
import { PriceService } from 'src/price/price.service';

@Module({
  providers: [PriceService],
  exports: [PriceService],
})
export class PriceModule {}
