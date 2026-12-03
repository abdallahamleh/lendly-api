// The booking emails in one place. Operations change state and money; their callers decide whom
// to tell through these helpers. Every send is fire-and-forget.
import { eq, inArray } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { items, users, type BookingRow } from "../db/schema.js";
import {
  sendBookingCancelledEmail,
  sendHandoverExpiredCustomerEmail,
  sendHandoverExpiredLenderEmail,
  sendNeedsAttentionAdminEmail,
  sendPaymentReceivedCustomerEmail,
  sendPaymentReceivedLenderEmail,
  sendRentalCompletedCustomerEmail,
  sendRentalCompletedLenderEmail,
  sendRentalStartedCustomerEmail,
  sendRentalStartedLenderEmail,
  fireAndForget,
  type Mailer,
} from "../mail/mailer.js";
import { loadPayment } from "./rental-fee.js";
import { handoverDeadline, type BookingRole, type CloseReason } from "./statuses.js";

export interface NotifyDeps {
  db: typeof dbType;
  mailer: Mailer;
}

export async function loadParties(deps: NotifyDeps, booking: Pick<BookingRow, "itemId" | "lenderId" | "customerId">) {
  const [item] = await deps.db.select().from(items).where(eq(items.id, booking.itemId));
  const parties = await deps.db
    .select()
    .from(users)
    .where(inArray(users.id, [booking.lenderId, booking.customerId]));
  const byId = new Map(parties.map((u) => [u.id, u]));
  return { item, lender: byId.get(booking.lenderId), customer: byId.get(booking.customerId) };
}

export type PartyEmail = (to: string, itemTitle: string) => Promise<void>;

// One email to each party, customer first; `what` names the email in the failure log.
export async function notifyBoth(
  deps: NotifyDeps,
  booking: Pick<BookingRow, "itemId" | "lenderId" | "customerId">,
  send: { customer: PartyEmail; lender: PartyEmail },
  what: string,
): Promise<void> {
  const { item, lender, customer } = await loadParties(deps, booking);
  if (!item) return;
  if (customer) fireAndForget(send.customer(customer.email, item.title), `${what} (customer)`);
  if (lender) fireAndForget(send.lender(lender.email, item.title), `${what} (lender)`);
}

export async function notifyRentalStarted(deps: NotifyDeps, booking: BookingRow): Promise<void> {
  const { dueAt } = booking;
  if (!dueAt) return;
  await notifyBoth(
    deps,
    booking,
    {
      customer: (to, title) => sendRentalStartedCustomerEmail(deps.mailer, to, title, dueAt, booking.id),
      lender: (to, title) => sendRentalStartedLenderEmail(deps.mailer, to, title, dueAt, booking.id),
    },
    "rental-started",
  );
}

// Tells both parties the rental is complete; "sent" or "delayed" comes from the payment row.
export async function notifyRentalCompleted(deps: NotifyDeps, booking: BookingRow): Promise<void> {
  const { item, lender, customer } = await loadParties(deps, booking);
  if (!item) return;
  const payoutSent = Boolean((await loadPayment(deps.db, booking.id)).stripeTransferId);
  if (customer) {
    fireAndForget(
      sendRentalCompletedCustomerEmail(deps.mailer, customer.email, item.title, booking.id),
      "rental-completed (customer)",
    );
  }
  if (lender) {
    fireAndForget(
      sendRentalCompletedLenderEmail(
        deps.mailer,
        lender.email,
        item.title,
        booking.rentalFeeCzk - booking.commissionCzk,
        payoutSent,
        booking.id,
      ),
      "rental-completed (lender)",
    );
  }
}

// Emails each listed party, in the order given. `charged`: the rental fee was already captured.
export async function notifyCancelled(
  deps: NotifyDeps,
  booking: BookingRow,
  recipients: BookingRole[],
  closeReason: CloseReason,
  { charged = false }: { charged?: boolean } = {},
): Promise<void> {
  const { item, lender, customer } = await loadParties(deps, booking);
  if (!item) return;
  for (const role of recipients) {
    const party = role === "lender" ? lender : customer;
    if (!party) continue;
    fireAndForget(
      sendBookingCancelledEmail(deps.mailer, party.email, item.title, closeReason, role, charged),
      "booking-cancelled",
    );
  }
}

export async function notifyHandoverExpired(deps: NotifyDeps, booking: BookingRow): Promise<void> {
  await notifyBoth(
    deps,
    booking,
    {
      customer: (to, title) => sendHandoverExpiredCustomerEmail(deps.mailer, to, title),
      lender: (to, title) => sendHandoverExpiredLenderEmail(deps.mailer, to, title),
    },
    "handover-expired",
  );
}

// Tells the administrator about a newly flagged booking; a null (the flag CAS missed) sends nothing.
export function notifyAdminIfFlagged(
  deps: NotifyDeps,
  flagged: BookingRow | null,
  message: string | null = null,
): void {
  if (!flagged) return;
  fireAndForget(
    sendNeedsAttentionAdminEmail(deps.mailer, flagged.id, flagged.needsAttentionReason ?? "unknown", message),
    "needs-attention (admin)",
  );
}

export async function notifyPaymentReceived(deps: NotifyDeps, booking: BookingRow, paidAt: Date): Promise<void> {
  const { item, lender, customer } = await loadParties(deps, booking);
  if (!item) return;
  if (lender) {
    fireAndForget(
      sendPaymentReceivedLenderEmail(
        deps.mailer,
        lender.email,
        item.title,
        handoverDeadline(paidAt, item.handoverMethod),
        item.handoverMethod,
        booking.id,
      ),
      "payment-received (lender)",
    );
  }
  if (customer) {
    fireAndForget(
      sendPaymentReceivedCustomerEmail(
        deps.mailer,
        customer.email,
        item.title,
        booking.rentalFeeCzk,
        item.handoverMethod,
        booking.id,
      ),
      "payment-received (customer)",
    );
  }
}
