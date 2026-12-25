import { Module } from '@nestjs/common';
import { TenantTerminalModule } from '../tenant-terminal/tenant-terminal.module';
import { TenantRegistrationController } from './tenant-registration.controller';
import { TenantRegistrationService } from './tenant-registration.service';

@Module({
	imports: [TenantTerminalModule],
	controllers: [TenantRegistrationController],
	providers: [TenantRegistrationService],
})
export class TenantRegistrationModule {}
