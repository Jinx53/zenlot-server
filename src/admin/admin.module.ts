import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { PrismaModule } from '../prisma/prisma.module';
import { ConfigModule } from '@nestjs/config';
import { AdminManagementGuard } from './admin-management.guard';
import { AnalyticsModule } from '../analytics/analytics.module';
import { SocketSessionModule } from '../auth/socket-session.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { BroadcastController } from './broadcast/broadcast.controller';
import { BroadcastService } from './broadcast/broadcast.service';
import {
  ADMIN_BROADCAST_QUEUE,
  BroadcastProcessor,
} from './broadcast/broadcast.processor';

@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    AnalyticsModule,
    SocketSessionModule,
    NotificationsModule,
    BullModule.registerQueue(
      { name: 'deletion' },
      { name: ADMIN_BROADCAST_QUEUE },
    ),
  ],
  controllers: [AdminController, BroadcastController],
  providers: [
    AdminService,
    AdminManagementGuard,
    BroadcastService,
    BroadcastProcessor,
  ],
})
export class AdminModule {}
