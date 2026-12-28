import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { DeletionProcessor } from './deletion.processor';
import { UserModule } from '../user/user.module';
import { ImportModule } from '../import/import.module';

@Module({
  imports: [
    BullModule.registerQueue({
      name: 'deletion',
    }),
    UserModule,
    ImportModule,
  ],
  providers: [DeletionProcessor],
})
export class JobsModule {}
