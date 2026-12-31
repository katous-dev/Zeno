import { Global, Module } from '@nestjs/common';
import { RustfsAdminService } from './rustfs-admin.client';
import { RustfsS3Service } from './rustfs-s3.client';

@Global()
@Module({
  providers: [RustfsS3Service, RustfsAdminService],
  exports: [RustfsS3Service, RustfsAdminService],
})
export class RustfsModule {}
