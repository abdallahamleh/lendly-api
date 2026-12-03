import type { ItemHandoverMethod } from "../db/schema.js";
import {
  DECISION_WINDOW_MS,
  HANDOVER_CONFIRM_WINDOW_MS,
  PAYMENT_WINDOW_MS,
  type BookingRole,
  type CloseReason,
} from "../bookings/statuses.js";
import { EMAIL_VERIFY_TOKEN_TTL_MS, PASSWORD_RESET_TOKEN_TTL_MS } from "../auth/tokens.js";

export type EmailContent = { subject: string; html: string };

// Lender-controlled titles and user-supplied names/messages are escaped in every
// HTML body. Links we generate ourselves are left alone.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Subjects are plain text: strip CR/LF (header injection) instead of HTML-escaping.
export function sanitizeSubject(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

// Every email date reads "5 Nov 2026" (three-letter months, "Sep" not en-GB's "Sept");
// instants are shown in Prague time.
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// hourCycle "h23" avoids midnight showing as "24:00".
const pragueParts = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Prague",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function pragueDateParts(d: Date) {
  const parts = pragueParts.formatToParts(d);
  const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${Number(get("day"))} ${MONTHS[Number(get("month")) - 1]} ${get("year")}`,
    time: `${get("hour")}:${get("minute")}`,
  };
}

export function formatPragueDateTime(d: Date): string {
  const { date, time } = pragueDateParts(d);
  return `${date}, ${time}`;
}

export function formatPragueDate(d: Date): string {
  return pragueDateParts(d).date;
}

// A YYYY-MM-DD date as "5 Nov 2026", without a time-zone shift.
function formatCalendarDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

// A window constant as "24 hours" or "10 minutes".
function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const [count, unit] = minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

export function verificationEmailTemplate(link: string): EmailContent {
  return {
    subject: "Verify your Lendly email",
    html: `
      <div>
        <h1>Verify your email</h1>
        <p>Thanks for signing up for Lendly! Click the link below to verify your email address:</p>
        <p><a href="${link}">${link}</a></p>
        <p>This link expires in ${formatDuration(EMAIL_VERIFY_TOKEN_TTL_MS)}.</p>
      </div>
    `,
  };
}

export function passwordResetEmailTemplate(link: string): EmailContent {
  return {
    subject: "Reset your Lendly password",
    html: `
      <div>
        <h1>Reset your password</h1>
        <p>We received a request to reset your Lendly password. Click the link below to choose a new one:</p>
        <p><a href="${link}">${link}</a></p>
        <p>This link expires in ${formatDuration(PASSWORD_RESET_TOKEN_TTL_MS)}. If you didn't request this, you can safely ignore this email.</p>
      </div>
    `,
  };
}

export function welcomeEmailTemplate(name: string | null): EmailContent {
  const safeName = name ? escapeHtml(name) : null;
  const greeting = safeName ? `Hi ${safeName},` : "Hi there,";
  return {
    subject: "Welcome to Lendly!",
    html: `
      <div>
        <h1>Welcome to Lendly!</h1>
        <p>${greeting}</p>
        <p>Your email is verified and your account is ready to go. Start browsing tools to rent, or list your own to lend out.</p>
      </div>
    `,
  };
}

// To the lender at request creation; a null preferred pickup date means "agree over text".
export function bookingRequestEmailTemplate(
  itemTitle: string,
  deadline: Date,
  link: string,
  preferredPickupDate: string | null,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const pickupLine = preferredPickupDate
    ? `Preferred pickup: ${formatCalendarDate(preferredPickupDate)}`
    : "Pickup day: to be agreed";
  return {
    subject: `New booking request for "${sanitizeSubject(itemTitle)}"`,
    html: `
      <div>
        <h1>New booking request</h1>
        <p>You have a new booking request for "${safeTitle}". No payment yet; the customer pays after you accept.</p>
        <p>${pickupLine}</p>
        <p>Please accept or decline by ${formatPragueDateTime(deadline)}.</p>
        <p><a href="${link}">View request</a></p>
      </div>
    `,
  };
}

// To the customer when the lender didn't answer in time (decision_expired).
export function requestExpiredEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your booking request for "${sanitizeSubject(itemTitle)}" expired`,
    html: `
      <div>
        <h1>Booking request expired</h1>
        <p>The lender didn't respond to your request for "${safeTitle}" within ${formatDuration(DECISION_WINDOW_MS)}, so it has expired. You were not charged.</p>
      </div>
    `,
  };
}

// Lender-side counterpart of requestExpiredEmailTemplate.
export function lenderRequestExpiredEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your response window for "${sanitizeSubject(itemTitle)}" expired`,
    html: `
      <div>
        <h1>Request expired</h1>
        <p>You didn't respond to the request for "${safeTitle}" in time; it has expired.</p>
      </div>
    `,
  };
}

// To the customer when the lender accepts.
export function requestAcceptedEmailTemplate(itemTitle: string, deadline: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your booking request for "${sanitizeSubject(itemTitle)}" was accepted`,
    html: `
      <div>
        <h1>Booking accepted</h1>
        <p>Good news — the lender accepted your request to book "${safeTitle}". Please pay by ${formatPragueDateTime(deadline)} to confirm the booking.</p>
        <p><a href="${link}">Pay now</a></p>
      </div>
    `,
  };
}

const REJECT_REASON_COPY: Partial<Record<CloseReason, string>> = {
  declined: "The lender declined your request.",
  other_request_accepted: "The lender accepted another request for this item.",
  item_withdrawn: "The lender withdrew the item.",
};

// To the customer when a request is declined; the reason picks the text.
export function bookingRejectedEmailTemplate(itemTitle: string, reason: CloseReason): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const reasonText = REJECT_REASON_COPY[reason] ?? "The lender declined your request.";
  return {
    subject: `Your booking request for "${sanitizeSubject(itemTitle)}" was declined`,
    html: `
      <div>
        <h1>Request declined</h1>
        <p>${reasonText} You were not charged for "${safeTitle}".</p>
      </div>
    `,
  };
}

const CANCEL_REASON_COPY: Partial<Record<CloseReason, string>> = {
  payment_expired: "the payment window passed",
  handover_expired: "the handover didn't happen in time",
  packet_cancelled_externally: "the Packeta parcel was canceled",
  cancelled_by_customer: "the customer canceled it",
  cancelled_by_lender: "the lender canceled it",
  cancelled_by_lendly: "Lendly canceled it",
};

// After a cancel of an already-charged booking (admin only). The refund is made by hand in Stripe;
// a canceled booking never completes, so the lender gets no payout.
const CHARGED_CANCEL_COPY: Record<BookingRole, string> = {
  customer: "Your card was already charged for this rental. Lendly will refund the charge to your card.",
  lender: "The customer's payment will be refunded, so there is no payout for this booking.",
};

// charged: the rental fee was already captured. An uncharged customer is told the card wasn't charged.
export function bookingCancelledEmailTemplate(
  itemTitle: string,
  closeReason: CloseReason,
  recipient: BookingRole,
  charged: boolean,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const effectiveReason = CANCEL_REASON_COPY[closeReason] ?? "it was canceled";
  const safeReason = escapeHtml(effectiveReason);
  const chargeText = charged
    ? CHARGED_CANCEL_COPY[recipient]
    : recipient === "customer"
      ? "Your card was not charged."
      : null;
  const chargedLine = chargeText ? `\n        <p>${escapeHtml(chargeText)}</p>` : "";
  return {
    subject: `Your booking for "${sanitizeSubject(itemTitle)}" was canceled`,
    html: `
      <div>
        <h1>Booking canceled</h1>
        <p>Your booking for "${safeTitle}" was canceled: ${safeReason}.</p>${chargedLine}
      </div>
    `,
  };
}

export function paymentReceivedLenderEmailTemplate(
  itemTitle: string,
  deadline: Date,
  handoverMethod: ItemHandoverMethod,
  link: string,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const howText =
    handoverMethod === "box_fitting"
      ? "Download the label in Lendly and drop the package in any Z-BOX."
      : `Arrange a meeting with the customer to hand over the item in person. When you meet, you both confirm the handover in Lendly within ${formatDuration(HANDOVER_CONFIRM_WINDOW_MS)} of each other, and the customer's card is charged then.`;
  return {
    subject: `Time to hand over "${sanitizeSubject(itemTitle)}"`,
    html: `
      <div>
        <h1>Payment received</h1>
        <p>The customer paid for "${safeTitle}". ${howText}</p>
        <p>Please hand it over by ${formatPragueDateTime(deadline)}.</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

export function paymentReceivedCustomerEmailTemplate(
  itemTitle: string,
  amountCzk: number,
  handoverMethod: ItemHandoverMethod,
  link: string,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const chargeText =
    handoverMethod === "box_fitting"
      ? "It will only be charged when the lender drops the parcel off with Packeta."
      : `When you meet, you both confirm the handover in Lendly within ${formatDuration(HANDOVER_CONFIRM_WINDOW_MS)} of each other, and your card is charged then.`;
  return {
    subject: `Payment confirmed for "${sanitizeSubject(itemTitle)}"`,
    html: `
      <div>
        <h1>Payment confirmed</h1>
        <p>${amountCzk} Kč has been reserved on your card for "${safeTitle}". ${chargeText}</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

export function paymentExpiredCustomerEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your booking for "${sanitizeSubject(itemTitle)}" was canceled — payment window passed`,
    html: `
      <div>
        <h1>Payment window passed</h1>
        <p>You didn't complete payment for "${safeTitle}" within ${formatDuration(PAYMENT_WINDOW_MS)}, so the booking was canceled. Your card was not charged.</p>
      </div>
    `,
  };
}

export function paymentExpiredLenderEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Booking for "${sanitizeSubject(itemTitle)}" canceled — customer didn't pay in time`,
    html: `
      <div>
        <h1>Payment window passed</h1>
        <p>The customer didn't complete payment for "${safeTitle}" within ${formatDuration(PAYMENT_WINDOW_MS)}, so the booking was canceled. The item is available again.</p>
      </div>
    `,
  };
}

// Neutral on purpose: it blames no one.
export function handoverExpiredCustomerEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your booking for "${sanitizeSubject(itemTitle)}" was canceled`,
    html: `
      <div>
        <h1>Booking canceled</h1>
        <p>The handover for "${safeTitle}" didn't happen in time, so the booking was canceled. You were not charged.</p>
      </div>
    `,
  };
}

export function handoverExpiredLenderEmailTemplate(itemTitle: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Booking for "${sanitizeSubject(itemTitle)}" canceled`,
    html: `
      <div>
        <h1>Booking canceled</h1>
        <p>The handover for "${safeTitle}" didn't happen in time, so the booking was canceled. The item is available again.</p>
      </div>
    `,
  };
}

export function rentalStartedCustomerEmailTemplate(itemTitle: string, dueAt: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your rental of "${sanitizeSubject(itemTitle)}" has started`,
    html: `
      <div>
        <h1>Rental started</h1>
        <p>You now have "${safeTitle}". It's due back by ${formatPragueDateTime(dueAt)}.</p>
        <p><a href="${link}">View booking</a></p>
        <p>Something not right? Use "Report a problem" on the booking.</p>
      </div>
    `,
  };
}

export function rentalStartedLenderEmailTemplate(itemTitle: string, dueAt: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Handover confirmed for "${sanitizeSubject(itemTitle)}"`,
    html: `
      <div>
        <h1>Rental started</h1>
        <p>The customer now has "${safeTitle}". It's due back by ${formatPragueDateTime(dueAt)}.</p>
        <p><a href="${link}">View booking</a></p>
        <p>Something not right? Use "Report a problem" on the booking.</p>
      </div>
    `,
  };
}

export function dueReminderEmailTemplate(itemTitle: string, dueAt: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Reminder: "${sanitizeSubject(itemTitle)}" is due back soon`,
    html: `
      <div>
        <h1>Due back soon</h1>
        <p>"${safeTitle}" is due back by ${formatPragueDateTime(dueAt)}. Please return it on time.</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

export function overdueCustomerEmailTemplate(itemTitle: string, dueAt: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `"${sanitizeSubject(itemTitle)}" is overdue`,
    html: `
      <div>
        <h1>Overdue</h1>
        <p>"${safeTitle}" was due back by ${formatPragueDateTime(dueAt)} and is now overdue. Please return it as soon as possible.</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

export function overdueLenderEmailTemplate(itemTitle: string, dueAt: Date, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `"${sanitizeSubject(itemTitle)}" is overdue`,
    html: `
      <div>
        <h1>Overdue</h1>
        <p>The customer's rental of "${safeTitle}" was due back by ${formatPragueDateTime(dueAt)} and is now overdue. Lendly will step in if it isn't returned soon.</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

// To the lender when the return parcel reaches their Z-BOX.
export function returnArrivedEmailTemplate(
  itemTitle: string,
  zboxName: string,
  storedUntil: Date | null,
  link: string,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const safeZbox = escapeHtml(zboxName);
  const collectBy = storedUntil ? `by ${formatPragueDate(storedUntil)}` : "within 2 days";
  return {
    subject: `"${sanitizeSubject(itemTitle)}" is waiting for you at a Z-BOX`,
    html: `
      <div>
        <h1>Return arrived</h1>
        <p>Your item "${safeTitle}" is waiting in ${safeZbox} — collect it ${collectBy}.</p>
        <p>The Z-BOX holds it until then; you can extend by 1 day in the Packeta app.</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

export function rentalCompletedCustomerEmailTemplate(itemTitle: string, link: string): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  return {
    subject: `Your rental of "${sanitizeSubject(itemTitle)}" is complete`,
    html: `
      <div>
        <h1>Rental complete</h1>
        <p>Your rental of "${safeTitle}" is now closed. Thanks for using Lendly!</p>
        <p>How was it? <a href="${link}">Rate this rental</a></p>
      </div>
    `,
  };
}

// To the lender on completion; without a payout the text says "Payout delayed".
export function rentalCompletedLenderEmailTemplate(
  itemTitle: string,
  payoutCzk: number,
  payoutSent: boolean,
  link: string,
): EmailContent {
  const safeTitle = escapeHtml(itemTitle);
  const payoutText = payoutSent
    ? `Your payout of ${payoutCzk} Kč has been sent.`
    : "Payout delayed — Lendly is on it. We'll send your payout as soon as we can.";
  return {
    subject: `Rental of "${sanitizeSubject(itemTitle)}" is complete`,
    html: `
      <div>
        <h1>Rental complete</h1>
        <p>The rental of "${safeTitle}" is complete. ${payoutText}</p>
        <p><a href="${link}">View booking</a></p>
      </div>
    `,
  };
}

// To ADMIN_ALERT_EMAIL when a booking is flagged; message is the reporter's optional note.
export function needsAttentionAdminEmailTemplate(
  bookingId: string,
  reason: string,
  message: string | null,
  link: string,
): EmailContent {
  const safeReason = escapeHtml(reason);
  const messageHtml = message ? `<p>Message from the reporter: ${escapeHtml(message)}</p>` : "";
  return {
    subject: sanitizeSubject(`Booking ${bookingId} needs attention: ${reason}`),
    html: `
      <div>
        <h1>Booking needs attention</h1>
        <p>Booking ${bookingId} needs manual attention: ${safeReason}</p>
        ${messageHtml}
        <p><a href="${link}">Open the admin page</a></p>
      </div>
    `,
  };
}
