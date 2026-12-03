import { Module } from "@nestjs/common";
import { AgentModule } from "../agent/agent.module";
import { CompaniesModule } from "../companies/companies.module";
import { ContactEventsModule } from "../contact-events/contact-events.module";
import { DealsModule } from "../deals/deals.module";
import { TrpcModule } from "../trpc/trpc.module";
import { InstantlyRouter } from "./instantly.router";
import { InstantlyService } from "./instantly.service";
import { InstantlyFilingService } from "./instantly-filing.service";
import { InstantlySyncService } from "./instantly-sync.service";

@Module({
	imports: [
		TrpcModule,
		AgentModule,
		CompaniesModule,
		ContactEventsModule,
		DealsModule,
	],
	providers: [
		InstantlyFilingService,
		InstantlySyncService,
		InstantlyRouter,
		InstantlyService,
	],
})
export class InstantlyModule {}
