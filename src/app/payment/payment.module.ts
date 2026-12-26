import { Module } from '@nestjs/common';
import { TenantTerminalModule } from '../tenant-terminal/tenant-terminal.module';
import { PaymentController } from './payment.controller';
import { PaymentService } from './payment.service';

@Module({
	imports: [TenantTerminalModule],
	controllers: [PaymentController],
	providers: [PaymentService],
	exports: [PaymentService],
})
export class PaymentModule {}
