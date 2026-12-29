import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { DeletionProcessor } from './deletion.processor';
import { UserModule } from '../user/user.module';
import { ImportModule } from '../import/import.module';
import { ExportModule } from '../export/export.module';

@Module({
  imports: [
    BullModule.registerQueue({
      name: 'deletion',
    }),
    UserModule,
    ImportModule,
    ExportModule,
  ],
  providers: [DeletionProcessor],
})
export class JobsModule {}
