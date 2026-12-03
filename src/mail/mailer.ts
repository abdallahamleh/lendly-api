import { Resend } from "resend";
import { env } from "../env.js";
import type { BookingRole, CloseReason } from "../bookings/statuses.js";
import type { ItemHandoverMethod } from "../db/schema.js";
import {
  verificationEmailTemplate,
  passwordResetEmailTemplate,
  welcomeEmailTemplate,
  bookingRequestEmailTemplate,
  requestExpiredEmailTemplate,
  lenderRequestExpiredEmailTemplate,
  requestAcceptedEmailTemplate,
  bookingRejectedEmailTemplate,
  bookingCancelledEmailTemplate,
  paymentReceivedLenderEmailTemplate,
  paymentReceivedCustomerEmailTemplate,
  paymentExpiredCustomerEmailTemplate,
  paymentExpiredLenderEmailTemplate,
  handoverExpiredCustomerEmailTemplate,
  handoverExpiredLenderEmailTemplate,
  rentalStartedCustomerEmailTemplate,
  rentalStartedLenderEmailTemplate,
  dueReminderEmailTemplate,
  overdueCustomerEmailTemplate,
  overdueLenderEmailTemplate,
  returnArrivedEmailTemplate,
  rentalCompletedCustomerEmailTemplate,
  rentalCompletedLenderEmailTemplate,
  needsAttentionAdminEmailTemplate,
  type EmailContent,
} from "./templates.js";

export interface Mailer {
  sendEmail(to: string, subject: string, html: string): Promise<void>;
}

export class ConsoleMailer implements Mailer {
  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    console.log(`[console-mailer] To: ${to} | Subject: ${subject}\n${html}`);
  }
}

export class ResendMailer implements Mailer {
  private client: Resend;
  private from: string;

  constructor(apiKey: string, from: string) {
    this.client = new Resend(apiKey);
    this.from = from;
  }

  async sendEmail(to: string, subject: string, html: string): Promise<void> {
    const { error } = await this.client.emails.send({ from: this.from, to, subject, html });
    if (error) {
      throw new Error(`Resend failed to send email: ${error.message}`);
    }
  }
}

export function createDefaultMailer(): Mailer {
  if (env.NODE_ENV === "test") return new ConsoleMailer();
  if (!env.RESEND_API_KEY) {
    console.warn(
      "[mailer] RESEND_API_KEY not set — falling back to console-log mailer. Emails will not actually send.",
    );
    return new ConsoleMailer();
  }
  return new ResendMailer(env.RESEND_API_KEY, env.EMAIL_FROM);
}

// Both parties land on My bookings (it shows both sides), deep-linked to the booking.
function bookingLink(bookingId: string): string {
  return `${env.FRONTEND_URL}/my-bookings?booking=${bookingId}`;
}

function send(mailer: Mailer, to: string, { subject, html }: EmailContent): Promise<void> {
  return mailer.sendEmail(to, subject, html);
}

// A failed email is logged, never thrown: the state change already happened.
export function fireAndForget(promise: Promise<void>, what: string): void {
  promise.catch((err) => console.error(`[mailer] Failed to send ${what} email:`, err));
}

export async function sendVerificationEmail(mailer: Mailer, to: string, token: string): Promise<void> {
  await send(mailer, to, verificationEmailTemplate(`${env.FRONTEND_URL}/verify-email?token=${token}`));
}

export async function sendPasswordResetEmail(mailer: Mailer, to: string, token: string): Promise<void> {
  await send(mailer, to, passwordResetEmailTemplate(`${env.FRONTEND_URL}/reset-password?token=${token}`));
}

export async function sendWelcomeEmail(mailer: Mailer, to: string, name: string | null): Promise<void> {
  await send(mailer, to, welcomeEmailTemplate(name));
}

// To the lender at request creation.
export async function sendBookingRequestEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  deadline: Date,
  bookingId: string,
  preferredPickupDate: string | null,
): Promise<void> {
  await send(mailer, to, bookingRequestEmailTemplate(itemTitle, deadline, bookingLink(bookingId), preferredPickupDate));
}

export async function sendRequestExpiredEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, requestExpiredEmailTemplate(itemTitle));
}

export async function sendLenderRequestExpiredEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, lenderRequestExpiredEmailTemplate(itemTitle));
}

// To the customer when the lender accepts.
export async function sendRequestAcceptedEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  deadline: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, requestAcceptedEmailTemplate(itemTitle, deadline, bookingLink(bookingId)));
}

// reason drives the copy (declined / other_request_accepted / item_withdrawn).
export async function sendBookingRejectedEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  reason: CloseReason,
): Promise<void> {
  await send(mailer, to, bookingRejectedEmailTemplate(itemTitle, reason));
}

export async function sendBookingCancelledEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  closeReason: CloseReason,
  recipient: BookingRole,
  charged: boolean,
): Promise<void> {
  await send(mailer, to, bookingCancelledEmailTemplate(itemTitle, closeReason, recipient, charged));
}

export async function sendPaymentReceivedLenderEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  deadline: Date,
  handoverMethod: ItemHandoverMethod,
  bookingId: string,
): Promise<void> {
  await send(
    mailer,
    to,
    paymentReceivedLenderEmailTemplate(itemTitle, deadline, handoverMethod, bookingLink(bookingId)),
  );
}

export async function sendPaymentReceivedCustomerEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  amountCzk: number,
  handoverMethod: ItemHandoverMethod,
  bookingId: string,
): Promise<void> {
  await send(
    mailer,
    to,
    paymentReceivedCustomerEmailTemplate(itemTitle, amountCzk, handoverMethod, bookingLink(bookingId)),
  );
}

export async function sendPaymentExpiredCustomerEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, paymentExpiredCustomerEmailTemplate(itemTitle));
}

export async function sendPaymentExpiredLenderEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, paymentExpiredLenderEmailTemplate(itemTitle));
}

export async function sendHandoverExpiredCustomerEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, handoverExpiredCustomerEmailTemplate(itemTitle));
}

export async function sendHandoverExpiredLenderEmail(mailer: Mailer, to: string, itemTitle: string): Promise<void> {
  await send(mailer, to, handoverExpiredLenderEmailTemplate(itemTitle));
}

export async function sendRentalStartedCustomerEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  dueAt: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, rentalStartedCustomerEmailTemplate(itemTitle, dueAt, bookingLink(bookingId)));
}

export async function sendRentalStartedLenderEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  dueAt: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, rentalStartedLenderEmailTemplate(itemTitle, dueAt, bookingLink(bookingId)));
}

// To the customer ahead of the due date.
export async function sendDueReminderEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  dueAt: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, dueReminderEmailTemplate(itemTitle, dueAt, bookingLink(bookingId)));
}

export async function sendOverdueCustomerEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  dueAt: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, overdueCustomerEmailTemplate(itemTitle, dueAt, bookingLink(bookingId)));
}

export async function sendOverdueLenderEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  dueAt: Date,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, overdueLenderEmailTemplate(itemTitle, dueAt, bookingLink(bookingId)));
}

// To the lender when the return parcel reaches their Z-BOX.
export async function sendReturnArrivedEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  zboxName: string,
  storedUntil: Date | null,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, returnArrivedEmailTemplate(itemTitle, zboxName, storedUntil, bookingLink(bookingId)));
}

export async function sendRentalCompletedCustomerEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, rentalCompletedCustomerEmailTemplate(itemTitle, bookingLink(bookingId)));
}

export async function sendRentalCompletedLenderEmail(
  mailer: Mailer,
  to: string,
  itemTitle: string,
  payoutCzk: number,
  payoutSent: boolean,
  bookingId: string,
): Promise<void> {
  await send(mailer, to, rentalCompletedLenderEmailTemplate(itemTitle, payoutCzk, payoutSent, bookingLink(bookingId)));
}

// Sent to ADMIN_ALERT_EMAIL whenever a booking is flagged needsAttention.
// Without that address the alert is only logged.
export async function sendNeedsAttentionAdminEmail(
  mailer: Mailer,
  bookingId: string,
  reason: string,
  message: string | null = null,
): Promise<void> {
  if (!env.ADMIN_ALERT_EMAIL) {
    console.log(`[mailer] Booking ${bookingId} needs attention (${reason}); ADMIN_ALERT_EMAIL not set, so no email.`);
    return;
  }
  await send(
    mailer,
    env.ADMIN_ALERT_EMAIL,
    needsAttentionAdminEmailTemplate(bookingId, reason, message, `${env.FRONTEND_URL}/admin`),
  );
}
