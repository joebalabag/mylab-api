import { Module } from '@nestjs/common';
import { TenantTerminalController } from './tenant-terminal.controller';
import { TenantTerminalService } from './tenant-terminal.service';

@Module({
	controllers: [TenantTerminalController],
	providers: [TenantTerminalService],
	exports: [TenantTerminalService],
})
export class TenantTerminalModule {}
