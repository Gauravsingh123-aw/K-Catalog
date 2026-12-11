ALTER TABLE "sellers" RENAME COLUMN "dg_key" TO "dg_tenant_id";--> statement-breakpoint
ALTER TABLE "sellers" DROP CONSTRAINT "sellers_dg_key_unique";--> statement-breakpoint
ALTER TABLE "sellers" ADD CONSTRAINT "sellers_dg_tenant_id_unique" UNIQUE("dg_tenant_id");