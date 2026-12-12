import { Module } from '@nestjs/common';
import { AccessKeyController } from './access-key.controller';
import { AccessKeyService } from './access-key.service';
import { SecretCipherService } from './secret-cipher.service';

@Module({
  controllers: [AccessKeyController],
  providers: [AccessKeyService, SecretCipherService],
  exports: [AccessKeyService, SecretCipherService],
})
export class AccessKeyModule {}
