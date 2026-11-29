CREATE TABLE "event_sales_channels" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_seats" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"tier_id" text NOT NULL,
	"table_id" text NOT NULL,
	"number" integer NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_tables" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"tier_id" text NOT NULL,
	"label" text NOT NULL,
	"position" integer NOT NULL,
	"capacity" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"channel_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "event_tables_capacity_positive" CHECK ("event_tables"."capacity" > 0),
	CONSTRAINT "event_tables_status_valid" CHECK ("event_tables"."status" in ('active', 'blocked'))
);
--> statement-breakpoint
CREATE TABLE "inventory_events" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"tier_id" text,
	"table_id" text,
	"seat_id" text,
	"order_id" text,
	"action" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"actor_name" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seat_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"seat_id" text NOT NULL,
	"table_id" text NOT NULL,
	"tier_id" text NOT NULL,
	"event_id" text NOT NULL,
	"kind" text NOT NULL,
	"unit" text,
	"order_id" text,
	"expires_at" timestamp,
	"released_at" timestamp,
	"release_reason" text,
	"note" text DEFAULT '' NOT NULL,
	"created_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "seat_claims_kind_valid" CHECK ("seat_claims"."kind" in ('hold', 'booked', 'blocked')),
	CONSTRAINT "seat_claims_owner" CHECK (("seat_claims"."kind" = 'blocked') = ("seat_claims"."order_id" is null) and ("seat_claims"."kind" = 'blocked') = ("seat_claims"."unit" is null)),
	CONSTRAINT "seat_claims_unit_valid" CHECK ("seat_claims"."unit" is null or "seat_claims"."unit" in ('seat', 'table')),
	CONSTRAINT "seat_claims_hold_expiry" CHECK (("seat_claims"."kind" = 'hold') = ("seat_claims"."expires_at" is not null)),
	CONSTRAINT "seat_claims_release" CHECK (("seat_claims"."released_at" is null) = ("seat_claims"."release_reason" is null))
);
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "unit" text DEFAULT 'ticket' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "hold_expires_at" timestamp;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "checkout_url" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "sales_channel_id" text;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD COLUMN "kind" text DEFAULT 'general' NOT NULL;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD COLUMN "booking_mode" text;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD COLUMN "seats_per_table" integer;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD COLUMN "table_prefix" text;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD COLUMN "table_price_minor" bigint;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "seat_id" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "revoked_at" timestamp;--> statement-breakpoint
ALTER TABLE "event_sales_channels" ADD CONSTRAINT "event_sales_channels_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_seats" ADD CONSTRAINT "event_seats_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_seats" ADD CONSTRAINT "event_seats_tier_id_ticket_tiers_id_fk" FOREIGN KEY ("tier_id") REFERENCES "public"."ticket_tiers"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_seats" ADD CONSTRAINT "event_seats_table_id_event_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."event_tables"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_tables" ADD CONSTRAINT "event_tables_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_tables" ADD CONSTRAINT "event_tables_tier_id_ticket_tiers_id_fk" FOREIGN KEY ("tier_id") REFERENCES "public"."ticket_tiers"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "event_tables" ADD CONSTRAINT "event_tables_channel_id_event_sales_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."event_sales_channels"("id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "inventory_events" ADD CONSTRAINT "inventory_events_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seat_claims" ADD CONSTRAINT "seat_claims_seat_id_event_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "public"."event_seats"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seat_claims" ADD CONSTRAINT "seat_claims_table_id_event_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."event_tables"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seat_claims" ADD CONSTRAINT "seat_claims_tier_id_ticket_tiers_id_fk" FOREIGN KEY ("tier_id") REFERENCES "public"."ticket_tiers"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seat_claims" ADD CONSTRAINT "seat_claims_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seat_claims" ADD CONSTRAINT "seat_claims_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "event_sales_channels_name_idx" ON "event_sales_channels" USING btree ("event_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "event_seats_number_idx" ON "event_seats" USING btree ("table_id","number");--> statement-breakpoint
CREATE UNIQUE INDEX "event_seats_label_idx" ON "event_seats" USING btree ("event_id","label");--> statement-breakpoint
CREATE INDEX "event_seats_tier_idx" ON "event_seats" USING btree ("tier_id");--> statement-breakpoint
CREATE UNIQUE INDEX "event_tables_label_idx" ON "event_tables" USING btree ("event_id","label");--> statement-breakpoint
CREATE UNIQUE INDEX "event_tables_position_idx" ON "event_tables" USING btree ("tier_id","position");--> statement-breakpoint
CREATE INDEX "event_tables_tier_idx" ON "event_tables" USING btree ("tier_id");--> statement-breakpoint
CREATE INDEX "inventory_events_event_idx" ON "inventory_events" USING btree ("event_id","created_at");--> statement-breakpoint
CREATE INDEX "inventory_events_order_idx" ON "inventory_events" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "seat_claims_active_seat_idx" ON "seat_claims" USING btree ("seat_id") WHERE "seat_claims"."released_at" is null;--> statement-breakpoint
CREATE INDEX "seat_claims_active_table_idx" ON "seat_claims" USING btree ("table_id") WHERE "seat_claims"."released_at" is null;--> statement-breakpoint
CREATE INDEX "seat_claims_active_tier_idx" ON "seat_claims" USING btree ("tier_id") WHERE "seat_claims"."released_at" is null;--> statement-breakpoint
CREATE INDEX "seat_claims_order_idx" ON "seat_claims" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "seat_claims_hold_expiry_idx" ON "seat_claims" USING btree ("expires_at") WHERE "seat_claims"."kind" = 'hold' and "seat_claims"."released_at" is null;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_seat_id_event_seats_id_fk" FOREIGN KEY ("seat_id") REFERENCES "public"."event_seats"("id") ON DELETE set null ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "orders_idempotency_key_idx" ON "orders" USING btree ("idempotency_key") WHERE "orders"."idempotency_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_live_seat_idx" ON "tickets" USING btree ("seat_id") WHERE "tickets"."seat_id" is not null and "tickets"."revoked_at" is null;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD CONSTRAINT "ticket_tiers_kind_valid" CHECK ("ticket_tiers"."kind" in ('general', 'table'));--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD CONSTRAINT "ticket_tiers_table_config" CHECK (("ticket_tiers"."kind" = 'general' and "ticket_tiers"."booking_mode" is null and "ticket_tiers"."seats_per_table" is null and "ticket_tiers"."table_prefix" is null and "ticket_tiers"."table_price_minor" is null) or ("ticket_tiers"."kind" = 'table' and "ticket_tiers"."booking_mode" in ('individual_only', 'table_only', 'flexible') and "ticket_tiers"."seats_per_table" > 0 and "ticket_tiers"."table_prefix" is not null and ("ticket_tiers"."booking_mode" = 'individual_only') = ("ticket_tiers"."table_price_minor" is null) and "ticket_tiers"."quantity" % "ticket_tiers"."seats_per_table" = 0));--> statement-breakpoint
ALTER TABLE "ticket_tiers" ADD CONSTRAINT "ticket_tiers_prices_non_negative" CHECK ("ticket_tiers"."price_minor" >= 0 and ("ticket_tiers"."table_price_minor" is null or "ticket_tiers"."table_price_minor" >= 0));