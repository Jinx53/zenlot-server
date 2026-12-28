import { Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { TradeService } from './trade.service';
import { TradeController } from './trade.controller';
import { TradeReflectionController } from './trade-reflection.controller';
import { TradeReflectionService } from './trade-reflection.service';
import { QuoteModule } from '../quote/quote.module';
import { RiskModule } from '../risk/risk.module';
import { EvaluationModule } from '../evaluation/evaluation.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { TradeAutoCloseProcessor } from './trade-auto-close.processor';
import {
  TRADE_AUTO_CLOSE_QUEUE,
  TradeAutoCloseService,
} from './trade-auto-close.service';

@Module({
  imports: [
    QuoteModule,
    RiskModule,
    EvaluationModule,
    NotificationsModule,
    BullModule.registerQueue({
      name: TRADE_AUTO_CLOSE_QUEUE,
    }),
  ],
  controllers: [TradeReflectionController, TradeController],
  providers: [
    TradeReflectionService,
    TradeService,
    TradeAutoCloseService,
    TradeAutoCloseProcessor,
  ],
})
export class TradeModule {}
