import { Module } from "@nestjs/common";
import { GoogleModule } from "../google/google.module";
import { GranolaModule } from "../granola/granola.module";
import { TrpcModule } from "../trpc/trpc.module";
import { IntakeRouter } from "./intake.router";
import { IntakeService } from "./intake.service";

@Module({
	imports: [TrpcModule, GoogleModule, GranolaModule],
	providers: [IntakeService, IntakeRouter],
})
export class IntakeModule {}
