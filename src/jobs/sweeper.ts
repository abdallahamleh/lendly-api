import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, or } from "drizzle-orm";
import { bookingPayments, bookings, items, stripeEvents, tokens, users, type PacketRow } from "../db/schema.js";
import {
  dropoffLeg,
  dropoffLegOf,
  recordPacketError,
  returnLeg,
  returnLegOf,
  savePacketStatus,
  saveReturnPacket,
  stampDropoffPacket,
  type PacketLeg,
} from "../bookings/packets.js";
import { captureRentalFee, releaseRentalFee, transferLenderPayout, type ParcelDeps } from "../bookings/rental-fee.js";
import { reapAwaitingPaymentBooking } from "../bookings/checkout.js";
import { closeBooking, flagNeedsAttention } from "../bookings/transitions.js";
import {
  cancelPaidParcelBooking,
  completeParcelReturn,
  markParcelHandedOver,
  markParcelPickedUp,
  markParcelReturning,
} from "../bookings/parcel.js";
import {
  DECISION_WINDOW_MS,
  DUE_REMINDER_BEFORE_MS,
  IN_PERSON_HANDOVER_WINDOW_MS,
  PARCEL_DROPOFF_WINDOW_MS,
  PAYMENT_WINDOW_MS,
  RECONCILE_GRACE_MS,
  STALE_ACTIVE_AFTER_DUE_MS,
  STALE_IN_TRANSIT_MS,
  type BookingStatus,
} from "../bookings/statuses.js";
import {
  sendDueReminderEmail,
  sendLenderRequestExpiredEmail,
  sendOverdueCustomerEmail,
  sendOverdueLenderEmail,
  sendPaymentExpiredCustomerEmail,
  sendPaymentExpiredLenderEmail,
  sendRequestExpiredEmail,
  sendReturnArrivedEmail,
  fireAndForget,
} from "../mail/mailer.js";
import {
  loadParties,
  notifyBoth,
  notifyCancelled,
  notifyHandoverExpired,
  notifyAdminIfFlagged,
  notifyRentalCompleted,
  notifyRentalStarted,
} from "../bookings/notify.js";
import {
  buildPacketInput,
  isInNetwork,
  PACKET_STATUS_CANCELLED,
  PACKET_STATUS_DELIVERED,
  PACKET_STATUS_READY_FOR_PICKUP,
  PACKET_STATUS_REJECTED,
  PACKET_STATUS_RETURNED,
  type PacketStatusState,
} from "../packeta/packet-provider.js";

// Per-row isolation: a row whose work throws is logged and the step moves on.
export async function each<T>(rows: T[], fn: (row: T) => Promise<void>): Promise<void> {
  for (const row of rows) {
    try {
      await fn(row);
    } catch (err) {
      console.error("[sweeper] step failed for one booking:", err);
    }
  }
}

function ago(now: Date, ms: number): Date {
  return new Date(now.getTime() - ms);
}

// Saves a leg's latest Packeta status; on a failed lookup records the error and returns null (retried next tick).
async function pollLeg(
  deps: ParcelDeps,
  bookingId: string,
  leg: PacketLeg,
  packet: PacketRow,
  now: Date,
): Promise<PacketStatusState | null> {
  let state: PacketStatusState;
  try {
    state = await deps.packetProvider.getPacketStatus(packet.packetId!);
  } catch (err) {
    await recordPacketError(deps.db, bookingId, leg, err, now);
    return null;
  }
  if (state.status !== packet.status || packet.error) {
    await savePacketStatus(deps.db, packet.id, state.status, now);
  }
  return state;
}

// Retention for used or expired tokens and Stripe event ids (Stripe retries a webhook for 3 days at most).
const TOKEN_RETENTION_MS = 7 * 24 * 3600_000;
const STRIPE_EVENT_RETENTION_MS = 30 * 24 * 3600_000;

// One tick: all steps share `now`; a failing step is logged and the rest still run.
const SWEEP_STEPS: ((deps: ParcelDeps, now: Date) => Promise<void>)[] = [
  expireUndecidedRequests, // 1
  expireUnpaidBookings, // 2
  createDropoffPackets, // 3
  pollDropoffPackets, // 4
  enforceHandoverDeadlines, // 5
  createReturnPackets, // 6
  pollReturnPackets, // 7
  sendDueReminders, // 8
  sendOverdueNotices, // 9
  flagStaleBookings, // 10
  reconcileCaptures, // 11
  reconcileTransfers, // 12
  reconcileReleases, // 13
  pruneOldRows, // 14
];

export async function runSweep(deps: ParcelDeps, now: Date = new Date()): Promise<void> {
  for (const step of SWEEP_STEPS) {
    try {
      await step(deps, now);
    } catch (err) {
      console.error(`[sweeper] step ${step.name} failed:`, err);
    }
  }
}

// 1. Decision timeout: rejects a request the lender left undecided past DECISION_WINDOW_MS.
async function expireUndecidedRequests(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, mailer } = deps;
  const undecided = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.status, "pending"), lt(bookings.createdAt, ago(now, DECISION_WINDOW_MS))));
  await each(undecided, async (booking) => {
    const closed = await closeBooking(deps, booking.id, ["pending"], "rejected", "decision_expired");
    if (!closed) return;
    await notifyBoth(
      deps,
      closed,
      {
        customer: (to, title) => sendRequestExpiredEmail(mailer, to, title),
        lender: (to, title) => sendLenderRequestExpiredEmail(mailer, to, title),
      },
      "request-expired",
    );
  });
}

// 2. Payment timeout: expires an accepted booking left unpaid past PAYMENT_WINDOW_MS; the reaper asks Stripe first (a paid session is applied, never canceled).
async function expireUnpaidBookings(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, mailer } = deps;
  const unpaid = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.status, "awaiting_payment"), lt(bookings.acceptedAt, ago(now, PAYMENT_WINDOW_MS))));
  await each(unpaid, async (booking) => {
    const result = await reapAwaitingPaymentBooking(deps, booking.id);
    if (result !== "cancelled") return;
    await notifyBoth(
      deps,
      booking,
      {
        customer: (to, title) => sendPaymentExpiredCustomerEmail(mailer, to, title),
        lender: (to, title) => sendPaymentExpiredLenderEmail(mailer, to, title),
      },
      "payment-expired",
    );
  });
}

// 3. Create drop-off packet: creates the Packeta drop-off packet for a paid parcel booking.
async function createDropoffPackets(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, packetProvider } = deps;
  // Past PARCEL_DROPOFF_WINDOW_MS: left to step 5, so no label is created only to be canceled.
  const needsDropoffPacket = await db
    .select({ booking: bookings, pointId: dropoffLeg.pointId })
    .from(bookings)
    .innerJoin(items, eq(items.id, bookings.itemId))
    .leftJoin(dropoffLeg, dropoffLegOf)
    .where(
      and(
        eq(bookings.status, "paid"),
        eq(items.handoverMethod, "box_fitting"),
        isNull(dropoffLeg.packetId),
        gte(bookings.paidAt, ago(now, PARCEL_DROPOFF_WINDOW_MS)),
      ),
    );
  await each(needsDropoffPacket, async ({ booking, pointId }) => {
    if (!pointId) {
      await recordPacketError(db, booking.id, "dropoff", "Customer has no pickup point selected", now);
      return;
    }
    let created: { packetId: string; barcode: string | null };
    try {
      const [customer] = await db.select().from(users).where(eq(users.id, booking.customerId));
      created = await packetProvider.createPacket(
        buildPacketInput("dropoff", booking, pointId, { name: customer?.name ?? null, email: customer?.email ?? "" }),
      );
    } catch (err) {
      await recordPacketError(db, booking.id, "dropoff", err, now);
      return;
    }
    const stamped = await stampDropoffPacket(db, booking.id, created, now);
    if (stamped) return;
    // The booking left `paid` meanwhile; the unsaved packet is never shipped and Packeta drops it.
    console.warn(
      `[sweeper] booking ${booking.id}: orphan drop-off packet ${created.packetId} (booking left paid during creation)`,
    );
  });
}

// 4. Poll drop-off: moves a parcel booking along its drop-off packet's Packeta status.
async function pollDropoffPackets(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  // Polling sees only the latest status, so one tick may apply several
  // transitions in order:
  //   paid + 11                -> cancelled (packet_cancelled_externally), released
  //   paid + in network        -> handed_over, captured (handedOverAt = Packeta time)
  //   handed_over + 7          -> active (pickedUpAt = Packeta time, dueAt = +N x 24h)
  //   handed_over + 10/17      -> needsAttention (not_collected_or_refused)
  const openDropoffs = await db
    .select({ booking: bookings, packet: dropoffLeg })
    .from(bookings)
    .innerJoin(dropoffLeg, dropoffLegOf)
    .where(
      and(
        inArray(bookings.status, ["paid", "handed_over"]),
        isNotNull(dropoffLeg.packetId),
        isNull(bookings.needsAttentionAt),
      ),
    );
  await each(openDropoffs, async ({ booking, packet }) => {
    const state = await pollLeg(deps, booking.id, "dropoff", packet, now);
    if (!state) return;
    const { status } = state;
    const at = state.at ?? now;

    let current = booking.status;
    if (current === "paid") {
      if (status === PACKET_STATUS_CANCELLED) {
        const closed = await closeBooking(deps, booking.id, ["paid"], "cancelled", "packet_cancelled_externally");
        if (!closed) return;
        await notifyCancelled(deps, closed, ["lender", "customer"], "packet_cancelled_externally");
        return;
      }
      if (!isInNetwork(status)) return;
      if (!(await markParcelHandedOver(deps, booking.id, at))) return;
      current = "handed_over";
    }
    if (current !== "handed_over") return;
    if (status === PACKET_STATUS_DELIVERED) {
      const activated = await markParcelPickedUp(deps, booking.id, at);
      if (activated) await notifyRentalStarted(deps, activated);
    } else if (status === PACKET_STATUS_RETURNED || status === PACKET_STATUS_REJECTED) {
      notifyAdminIfFlagged(
        deps,
        await flagNeedsAttention(deps, booking.id, ["handed_over"], "not_collected_or_refused"),
      );
    }
  });
}

// 5. Handover deadlines: cancels a paid booking whose handover window passed (parcel via the Packeta arbiter).
async function enforceHandoverDeadlines(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  // Counted from paidAt. Parcel: the arbiter decides; already_shipped moves on in step 4, unavailable retries.
  const parcelExpired = await db
    .select({ booking: bookings })
    .from(bookings)
    .innerJoin(items, eq(items.id, bookings.itemId))
    .where(
      and(
        eq(bookings.status, "paid"),
        eq(items.handoverMethod, "box_fitting"),
        lt(bookings.paidAt, ago(now, PARCEL_DROPOFF_WINDOW_MS)),
      ),
    );
  await each(parcelExpired, async ({ booking }) => {
    const result = await cancelPaidParcelBooking(deps, booking.id, "handover_expired");
    if (result === "cancelled") {
      await notifyHandoverExpired(deps, booking);
    } else if (result === "unavailable") {
      console.warn(
        `[sweeper] booking ${booking.id}: drop-off deadline passed but Packeta is unreachable; retrying next tick`,
      );
    }
  });

  const inPersonExpired = await db
    .select({ booking: bookings })
    .from(bookings)
    .innerJoin(items, eq(items.id, bookings.itemId))
    .where(
      and(
        eq(bookings.status, "paid"),
        eq(items.handoverMethod, "oversized_hazmat"),
        lt(bookings.paidAt, ago(now, IN_PERSON_HANDOVER_WINDOW_MS)),
      ),
    );
  await each(inPersonExpired, async ({ booking }) => {
    const closed = await closeBooking(deps, booking.id, ["paid"], "cancelled", "handover_expired");
    if (closed) await notifyHandoverExpired(deps, closed);
  });
}

// 6. Create return packet: creates the return packet once a parcel booking is active.
async function createReturnPackets(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, packetProvider } = deps;
  const needsReturnPacket = await db
    .select({ booking: bookings })
    .from(bookings)
    .innerJoin(items, eq(items.id, bookings.itemId))
    .leftJoin(returnLeg, returnLegOf)
    .where(
      and(
        eq(bookings.status, "active"),
        eq(items.handoverMethod, "box_fitting"),
        isNull(returnLeg.packetId),
        isNull(bookings.needsAttentionAt),
      ),
    );
  await each(needsReturnPacket, async ({ booking }) => {
    const [lender] = await db.select().from(users).where(eq(users.id, booking.lenderId));
    if (!lender?.packetaDefaultPickupPointId) {
      await recordPacketError(db, booking.id, "return", "Lender has no default pickup point", now);
      return;
    }
    try {
      const { packetId, barcode } = await packetProvider.createPacket(
        buildPacketInput("return", booking, lender.packetaDefaultPickupPointId, lender),
      );
      const values = {
        packetId,
        barcode,
        pointId: lender.packetaDefaultPickupPointId,
        pointName: lender.packetaDefaultPickupPointName,
        error: null,
        updatedAt: now,
      };
      await saveReturnPacket(db, booking.id, values);
    } catch (err) {
      await recordPacketError(db, booking.id, "return", err, now);
    }
  });
}

// 7. Poll return: moves a parcel booking along its return packet's Packeta status, completing it on arrival.
async function pollReturnPackets(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, mailer } = deps;
  // Poll return packets:
  //   5 -> complete + pay out, email the lender "collect by <storedUntil>"
  //   7 -> complete + pay out (5 may have been skipped)
  //   other in-network -> active -> returning (returnedAt = Packeta time)
  // A return that never reaches 5 or 7 is flagged by step 10; nothing pays out without it.
  const openReturns = await db
    .select({ booking: bookings, packet: returnLeg })
    .from(bookings)
    .innerJoin(returnLeg, returnLegOf)
    .where(
      and(
        inArray(bookings.status, ["active", "returning"]),
        isNotNull(returnLeg.packetId),
        isNull(bookings.needsAttentionAt),
      ),
    );
  await each(openReturns, async ({ booking, packet }) => {
    const state = await pollLeg(deps, booking.id, "return", packet, now);
    if (!state) return;
    const { status } = state;
    const at = state.at ?? now;

    if (status === PACKET_STATUS_READY_FOR_PICKUP || status === PACKET_STATUS_DELIVERED) {
      const completed = await completeParcelReturn(deps, booking.id, at);
      if (!completed) return;
      if (status === PACKET_STATUS_READY_FOR_PICKUP) {
        const { item, lender } = await loadParties(deps, completed);
        if (item && lender) {
          fireAndForget(
            sendReturnArrivedEmail(
              mailer,
              lender.email,
              item.title,
              packet.pointName ?? "your Z-BOX",
              state.storedUntil ?? null,
              completed.id,
            ),
            "return-arrived",
          );
        }
      }
      // This email closes the rental; the collect-by email (at 5) gave the pickup details.
      await notifyRentalCompleted(deps, completed);
      return;
    }
    if (isInNetwork(status) && booking.status === "active") {
      await markParcelReturning(deps, booking.id, at);
    }
  });
}

// 8. Due reminder: emails the customer once, DUE_REMINDER_BEFORE_MS before dueAt.
async function sendDueReminders(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, mailer } = deps;
  // One UPDATE stamps the due rows (once, via the NULL stamp), then they are emailed.
  const stamped = await db
    .update(bookings)
    .set({ dueReminderSentAt: now, updatedAt: now })
    .where(
      and(
        eq(bookings.status, "active"),
        lt(bookings.dueAt, new Date(now.getTime() + DUE_REMINDER_BEFORE_MS)),
        gt(bookings.dueAt, now),
        isNull(bookings.dueReminderSentAt),
        isNull(bookings.needsAttentionAt),
        // A 1-day rental is always within 24h of dueAt: a "due tomorrow" mail right after pickup is noise.
        gt(bookings.rentalDays, 1),
      ),
    )
    .returning();
  await each(stamped, async (booking) => {
    if (!booking.dueAt) return;
    const { item, customer } = await loadParties(deps, booking);
    if (item && customer) {
      fireAndForget(
        sendDueReminderEmail(mailer, customer.email, item.title, booking.dueAt, booking.id),
        "due-reminder",
      );
    }
  });
}

// 9. Overdue: emails both parties once at dueAt.
async function sendOverdueNotices(deps: ParcelDeps, now: Date): Promise<void> {
  const { db, mailer } = deps;
  // Stamped as in step 8; only when the customer can return it (in person, or a return label exists).
  const canReturn = db
    .select({ id: bookings.id })
    .from(bookings)
    .innerJoin(items, eq(items.id, bookings.itemId))
    .leftJoin(returnLeg, returnLegOf)
    .where(or(eq(items.handoverMethod, "oversized_hazmat"), isNotNull(returnLeg.packetId)));
  const stamped = await db
    .update(bookings)
    .set({ overdueNotifiedAt: now, updatedAt: now })
    .where(
      and(
        eq(bookings.status, "active"),
        lt(bookings.dueAt, now),
        isNull(bookings.overdueNotifiedAt),
        isNull(bookings.needsAttentionAt),
        inArray(bookings.id, canReturn),
      ),
    )
    .returning();
  await each(stamped, async (booking) => {
    const { dueAt } = booking;
    if (!dueAt) return;
    await notifyBoth(
      deps,
      booking,
      {
        customer: (to, title) => sendOverdueCustomerEmail(mailer, to, title, dueAt, booking.id),
        lender: (to, title) => sendOverdueLenderEmail(mailer, to, title, dueAt, booking.id),
      },
      "overdue",
    );
  });
}

// 10. Staleness: flags a booking stuck in transit or long overdue, and emails the administrator.
async function flagStaleBookings(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  const stale = await db
    .select()
    .from(bookings)
    .where(
      and(
        isNull(bookings.needsAttentionAt),
        or(
          and(eq(bookings.status, "handed_over"), lt(bookings.handedOverAt, ago(now, STALE_IN_TRANSIT_MS))),
          and(eq(bookings.status, "returning"), lt(bookings.returnedAt, ago(now, STALE_IN_TRANSIT_MS))),
          and(eq(bookings.status, "active"), lt(bookings.dueAt, ago(now, STALE_ACTIVE_AFTER_DUE_MS))),
        ),
      ),
    );
  await each(stale, async (booking) => {
    notifyAdminIfFlagged(deps, await flagNeedsAttention(deps, booking.id, [booking.status], `stale_${booking.status}`));
  });
}

// The booking statuses that come after the handover, so the rental fee must be captured.
const POST_HANDOVER_STATUSES = [
  "handed_over",
  "active",
  "returning",
  "completed",
] as const satisfies readonly BookingStatus[];

// 11. Reconcile capture: retries an uncaptured post-handover payment once, else flags capture_failed.
async function reconcileCaptures(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  // Attempt 2 (attempt 1 ran at handover). Skips handovers within the grace window: their capture may still be running.
  const uncaptured = await db
    .select({ booking: bookings })
    .from(bookings)
    .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
    .where(
      and(
        inArray(bookings.status, POST_HANDOVER_STATUSES),
        isNull(bookingPayments.capturedAt),
        isNull(bookings.needsAttentionAt),
        lt(bookings.handedOverAt, ago(now, RECONCILE_GRACE_MS)),
      ),
    );
  await each(uncaptured, async ({ booking }) => {
    if (await captureRentalFee(deps, booking.id)) return;
    notifyAdminIfFlagged(deps, await flagNeedsAttention(deps, booking.id, POST_HANDOVER_STATUSES, "capture_failed"));
  });
}

// 12. Reconcile transfer: retries a completed booking's missing lender payout once, else flags transfer_failed.
async function reconcileTransfers(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  // Attempt 2 (attempt 1 ran at completion). Skips completions within the grace window: their transfer may still be running.
  const untransferred = await db
    .select({ booking: bookings })
    .from(bookings)
    .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
    .where(
      and(
        eq(bookings.status, "completed"),
        isNotNull(bookingPayments.capturedAt),
        isNull(bookingPayments.stripeTransferId),
        isNull(bookings.needsAttentionAt),
        lt(bookings.completedAt, ago(now, RECONCILE_GRACE_MS)),
      ),
    );
  await each(untransferred, async ({ booking }) => {
    if (await transferLenderPayout(deps, booking)) return;
    notifyAdminIfFlagged(deps, await flagNeedsAttention(deps, booking.id, ["completed"], "transfer_failed"));
  });
}

// 13. Reconcile release: retries the hold release on a closed booking once, else flags release_failed.
async function reconcileReleases(deps: ParcelDeps, _now: Date): Promise<void> {
  const { db } = deps;
  // Attempt 2 (attempt 1 ran at close). No grace window: a release is idempotent at Stripe.
  const unreleased = await db
    .select({ payment: bookingPayments })
    .from(bookings)
    .innerJoin(bookingPayments, eq(bookingPayments.bookingId, bookings.id))
    .where(
      and(
        eq(bookings.status, "cancelled"),
        isNotNull(bookingPayments.stripePaymentIntentId),
        isNull(bookingPayments.releasedAt),
        isNull(bookingPayments.capturedAt),
        isNull(bookings.needsAttentionAt),
      ),
    );
  await each(unreleased, async ({ payment }) => {
    if (await releaseRentalFee(deps, payment)) return;
    notifyAdminIfFlagged(deps, await flagNeedsAttention(deps, payment.bookingId, ["cancelled"], "release_failed"));
  });
}

// 14. Pruning: deletes tokens and Stripe event ids past their retention (TOKEN_RETENTION_MS, STRIPE_EVENT_RETENTION_MS).
async function pruneOldRows(deps: ParcelDeps, now: Date): Promise<void> {
  const { db } = deps;
  const tokenCutoff = ago(now, TOKEN_RETENTION_MS);
  await db.delete(tokens).where(or(lt(tokens.expiresAt, tokenCutoff), lt(tokens.usedAt, tokenCutoff)));
  await db.delete(stripeEvents).where(lt(stripeEvents.processedAt, ago(now, STRIPE_EVENT_RETENTION_MS)));
}

export function startSweeper(deps: ParcelDeps, intervalMs = 60_000): () => Promise<void> {
  // Skip a tick while the previous one runs; shutdown waits for it.
  let inFlight: Promise<void> | null = null;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = runSweep(deps)
      .catch((err) => console.error("[sweeper] sweep failed:", err))
      .finally(() => {
        inFlight = null;
      });
  }, intervalMs);
  timer.unref();
  // Stops scheduling and resolves once the running tick has finished.
  return async () => {
    clearInterval(timer);
    await inFlight;
  };
}
