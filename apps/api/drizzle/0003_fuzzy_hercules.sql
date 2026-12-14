CREATE TABLE "product_refs" (
	"seller_id" uuid NOT NULL,
	"dg_product_id" text NOT NULL,
	"last_turn" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_refs_seller_id_dg_product_id_pk" PRIMARY KEY("seller_id","dg_product_id")
);
--> statement-breakpoint
ALTER TABLE "product_refs" ADD CONSTRAINT "product_refs_seller_id_sellers_id_fk" FOREIGN KEY ("seller_id") REFERENCES "public"."sellers"("id") ON DELETE no action ON UPDATE no action;