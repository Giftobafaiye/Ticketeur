ALTER TABLE "order_items" ALTER COLUMN "unit_price_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "subtotal_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "discount_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "fee_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "total_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "ticket_tiers" ALTER COLUMN "price_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payment_discrepancies" ALTER COLUMN "expected_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payment_discrepancies" ALTER COLUMN "paid_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payment_discrepancies" ALTER COLUMN "owed_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payout_adjustments" ALTER COLUMN "amount_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payout_transfers" ALTER COLUMN "amount_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payout_transfers" ALTER COLUMN "fee_minor" SET DATA TYPE bigint;--> statement-breakpoint
ALTER TABLE "payouts" ALTER COLUMN "amount_minor" SET DATA TYPE bigint;