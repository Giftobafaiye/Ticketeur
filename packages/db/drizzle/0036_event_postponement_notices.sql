CREATE TABLE "event_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"event_id" text NOT NULL,
	"payout_id" text,
	"batch_key" text NOT NULL,
	"email" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text DEFAULT '' NOT NULL,
	"message_id" text,
	"claimed_at" timestamp,
	"sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "event_notices_kind_valid" CHECK ("event_notices"."kind" in ('event_postponed', 'organizer_paid', 'admin_event_postponed')),
	CONSTRAINT "event_notices_status_valid" CHECK ("event_notices"."status" in ('pending', 'sending', 'sent', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "postponed_at" timestamp;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "postponed_from_date" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "postponement_note" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "event_notices" ADD CONSTRAINT "event_notices_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "event_notices_batch_email_idx" ON "event_notices" USING btree ("batch_key",lower("email"));--> statement-breakpoint
CREATE INDEX "event_notices_status_idx" ON "event_notices" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "event_notices_recent_idx" ON "event_notices" USING btree ("event_id","kind","created_at");--> statement-breakpoint
CREATE INDEX "event_notices_payout_idx" ON "event_notices" USING btree ("payout_id");