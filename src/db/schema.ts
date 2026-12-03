import {
  pgTable,
  pgEnum,
  uuid,
  text,
  boolean,
  integer,
  smallint,
  timestamp,
  date,
  index,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  BOOKING_ROLES,
  BOOKING_STATUSES,
  CLOSE_REASONS,
  OUT_STATUSES,
  MIN_RENTAL_DAYS,
  MAX_RENTAL_DAYS,
  MAX_REVIEW_COMMENT_LENGTH,
} from "../bookings/statuses.js";

export const authProviderEnum = pgEnum("auth_provider", ["local", "google"]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash"),
    name: text("name"),
    emailVerified: boolean("email_verified").notNull().default(false),
    isLender: boolean("is_lender").notNull().default(false),
    phoneNumber: text("phone_number"),
    isOnboarded: boolean("is_onboarded").notNull().default(false),
    authProvider: authProviderEnum("auth_provider").notNull().default("local"),
    passwordChangedAt: timestamp("password_changed_at", { withTimezone: true }),
    tosAcceptedAt: timestamp("tos_accepted_at", { withTimezone: true }),
    tosVersion: text("tos_version"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    stripeAccountId: text("stripe_account_id"),
    stripePayoutsEnabled: boolean("stripe_payouts_enabled").notNull().default(false),
    packetaDefaultPickupPointId: text("packeta_default_pickup_point_id"),
    packetaDefaultPickupPointName: text("packeta_default_pickup_point_name"),
    isAdmin: boolean("is_admin").notNull().default(false),
    // Null means not blocked.
    blockedAt: timestamp("blocked_at", { withTimezone: true }),
  },
  // The Connect webhook finds a user by account id; one Stripe account per user.
  (table) => [
    uniqueIndex("users_stripe_account_id_unique")
      .on(table.stripeAccountId)
      .where(sql`stripe_account_id is not null`),
  ],
);

export const tokenTypeEnum = pgEnum("token_type", ["email_verify", "password_reset"]);

export const tokens = pgTable(
  "tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    type: tokenTypeEnum("type").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Verify and reset links look the token up by its hash.
  (table) => [index("tokens_token_hash_idx").on(table.tokenHash)],
);

export const itemCategoryEnum = pgEnum("item_category", ["power_tools", "garden", "cleaning", "diy", "other"]);

export const itemStatusEnum = pgEnum("item_status", ["available", "maintenance", "retired"]);

export const itemHandoverMethodEnum = pgEnum("item_handover_method", ["box_fitting", "oversized_hazmat"]);
export type ItemHandoverMethod = (typeof itemHandoverMethodEnum.enumValues)[number];

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    lenderId: uuid("lender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull(),
    category: itemCategoryEnum("category").notNull(),
    pricePerDayCzk: integer("price_per_day_czk").notNull(),
    status: itemStatusEnum("status").notNull().default("available"),
    handoverMethod: itemHandoverMethodEnum("handover_method").notNull(),
    location: text("location").notNull(),
    // Optional, in-person only; shown to the lender and to the booking's parties after payment.
    pickupAddress: text("pickup_address"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("items_lender_id_idx").on(table.lenderId)],
);

export const itemPhotos = pgTable(
  "item_photos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("item_photos_item_id_idx").on(table.itemId)],
);

export const bookingStatusEnum = pgEnum("booking_status", BOOKING_STATUSES);
export const bookingCloseReasonEnum = pgEnum("booking_close_reason", CLOSE_REASONS);
export const bookingRoleEnum = pgEnum("booking_role", BOOKING_ROLES);

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    lenderId: uuid("lender_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: bookingStatusEnum("status").notNull().default("pending"),
    rentalDays: integer("rental_days").notNull(),
    closeReason: bookingCloseReasonEnum("close_reason"),
    needsAttentionReason: text("needs_attention_reason"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    handedOverAt: timestamp("handed_over_at", { withTimezone: true }),
    pickedUpAt: timestamp("picked_up_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }),
    returnedAt: timestamp("returned_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    dueReminderSentAt: timestamp("due_reminder_sent_at", { withTimezone: true }),
    overdueNotifiedAt: timestamp("overdue_notified_at", { withTimezone: true }),
    needsAttentionAt: timestamp("needs_attention_at", { withTimezone: true }),
    // In-person pending handover tap (paid only); cleared when the booking leaves `paid`.
    handoverPendingBy: bookingRoleEnum("handover_pending_by"),
    handoverPendingAt: timestamp("handover_pending_at", { withTimezone: true }),
    // The reporter's optional "Report a problem" note (≤ 500 chars), shown to the administrator.
    problemMessage: text("problem_message"),
    // The customer's preferred in-person pickup day; null = agree over text.
    preferredPickupDate: date("preferred_pickup_date", { mode: "string" }),
    // Price snapshot at creation.
    rentalFeeCzk: integer("rental_fee_czk").notNull().default(0),
    commissionCzk: integer("commission_czk").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("bookings_customer_id_idx").on(table.customerId),
    index("bookings_lender_id_idx").on(table.lenderId),
    index("bookings_item_id_idx").on(table.itemId),
    // Most sweep steps start from a status filter.
    index("bookings_status_idx").on(table.status),
    check("bookings_rental_days_check", sql.raw(`"rental_days" between ${MIN_RENTAL_DAYS} and ${MAX_RENTAL_DAYS}`)),
    uniqueIndex("bookings_one_out_per_item")
      .on(table.itemId)
      .where(sql.raw(`status in (${OUT_STATUSES.map((s) => `'${s}'`).join(",")})`)),
    uniqueIndex("bookings_one_pending_per_customer_item")
      .on(table.itemId, table.customerId)
      .where(sql`status = 'pending'`),
  ],
);

export const packetLegEnum = pgEnum("packet_leg", ["dropoff", "return"]);

// One row per Packeta leg: the drop-off leg (customer's Z-BOX, drop-off packet) and the return leg
// (lender's Z-BOX at the time). `error` is the leg's last Packeta failure, cleared by the next success.
export const bookingPackets = pgTable(
  "booking_packets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookingId: uuid("booking_id")
      .notNull()
      .references(() => bookings.id, { onDelete: "cascade" }),
    leg: packetLegEnum("leg").notNull(),
    pointId: text("point_id"),
    pointName: text("point_name"),
    packetId: text("packet_id"),
    status: integer("status"),
    barcode: text("barcode"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("booking_packets_booking_leg").on(table.bookingId, table.leg)],
);

// The mock Packeta's packets (dev/demo only): the stand-in for Packeta's own records.
// `status_at` stays null until the first change.
export const mockPackets = pgTable("mock_packets", {
  packetId: text("packet_id").primaryKey(),
  bookingId: uuid("booking_id")
    .notNull()
    .references(() => bookings.id, { onDelete: "cascade" }),
  leg: packetLegEnum("leg").notNull(),
  pointId: text("point_id"),
  status: integer("status").notNull().default(1),
  statusAt: timestamp("status_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// The booking's Stripe side, one row per booking. Each money step stamps its own column;
// `error` is the last Stripe failure, cleared by the next success.
export const bookingPayments = pgTable("booking_payments", {
  bookingId: uuid("booking_id")
    .primaryKey()
    .references(() => bookings.id, { onDelete: "cascade" }),
  stripeCheckoutSessionId: text("stripe_checkout_session_id"),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeChargeId: text("stripe_charge_id"),
  stripeTransferId: text("stripe_transfer_id"),
  capturedAt: timestamp("captured_at", { withTimezone: true }),
  releasedAt: timestamp("released_at", { withTimezone: true }),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// The customer's review of a completed rental, at most one per booking.
export const reviews = pgTable(
  "reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookingId: uuid("booking_id")
      .notNull()
      .unique()
      .references(() => bookings.id, { onDelete: "cascade" }),
    rating: smallint("rating").notNull(),
    comment: text("comment"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [
    check("reviews_rating_check", sql`"rating" between 1 and 5`),
    check("reviews_comment_length_check", sql.raw(`char_length("comment") <= ${MAX_REVIEW_COMMENT_LENGTH}`)),
  ],
);

export const stripeEvents = pgTable("stripe_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }).notNull().defaultNow(),
});

// Row shapes shared across the codebase, so no file re-derives its own alias.
export type UserRow = typeof users.$inferSelect;
export type ItemRow = typeof items.$inferSelect;
export type BookingRow = typeof bookings.$inferSelect;
export type PaymentRow = typeof bookingPayments.$inferSelect;
export type PacketRow = typeof bookingPackets.$inferSelect;
export type ReviewRow = typeof reviews.$inferSelect;
