CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target" text NOT NULL,
	"data" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "sellers" ADD COLUMN "pincode" text;--> statement-breakpoint
ALTER TABLE "sellers" ADD COLUMN "dg_key" text;--> statement-breakpoint
ALTER TABLE "sellers" ADD COLUMN "seller_app_key" text;--> statement-breakpoint
ALTER TABLE "sellers" ADD COLUMN "registered_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "outbox_due_idx" ON "outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
ALTER TABLE "sellers" ADD CONSTRAINT "sellers_dg_key_unique" UNIQUE("dg_key");--> statement-breakpoint
ALTER TABLE "sellers" ADD CONSTRAINT "sellers_seller_app_key_unique" UNIQUE("seller_app_key");