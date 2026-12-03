import { describe, it, expect } from "vitest";
import {
  escapeHtml,
  sanitizeSubject,
  formatPragueDateTime,
  formatPragueDate,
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
} from "./templates.js";

const MALICIOUS_TITLE = '<a href=x>click</a>"tool" & co';
// Per the task-8 brief: escaping tests should also cover a title with
// `<b>&'` specifically.
const XSS_TITLE = "<b>Drill</b> & Bob's Tool";
const SOME_LINK = "http://localhost:4200/my-bookings?booking=abc-123";

describe("verificationEmailTemplate", () => {
  it("includes the link and a clear subject", () => {
    const { subject, html } = verificationEmailTemplate("http://localhost:4200/verify-email?token=abc123");
    expect(subject).toBe("Verify your Lendly email");
    expect(html).toContain("http://localhost:4200/verify-email?token=abc123");
  });
});

describe("passwordResetEmailTemplate", () => {
  it("includes the link and a clear subject", () => {
    const { subject, html } = passwordResetEmailTemplate("http://localhost:4200/reset-password?token=xyz789");
    expect(subject).toBe("Reset your Lendly password");
    expect(html).toContain("http://localhost:4200/reset-password?token=xyz789");
  });
});

describe("welcomeEmailTemplate", () => {
  it("greets the user by name when given", () => {
    const { subject, html } = welcomeEmailTemplate("Anna");
    expect(subject).toBe("Welcome to Lendly!");
    expect(html).toContain("Hi Anna,");
  });

  it("escapes a malicious name", () => {
    const { html } = welcomeEmailTemplate(MALICIOUS_TITLE);
    expect(html).not.toContain("<a href=x>");
  });

  it("falls back to a generic greeting when name is null", () => {
    const { html } = welcomeEmailTemplate(null);
    expect(html).toContain("Hi there,");
  });
});

describe("escapeHtml", () => {
  it("escapes HTML-significant characters", () => {
    expect(escapeHtml("<a href=\"x\">click & 'run'</a>")).toBe(
      "&lt;a href=&quot;x&quot;&gt;click &amp; &#39;run&#39;&lt;/a&gt;",
    );
  });
});

describe("sanitizeSubject", () => {
  it("leaves HTML-significant characters like & alone", () => {
    expect(sanitizeSubject('click & "run"')).toBe('click & "run"');
  });

  it("collapses CR/LF into a space, preventing header/subject injection", () => {
    expect(sanitizeSubject("Drill\r\nBcc: attacker@evil.com")).toBe("Drill Bcc: attacker@evil.com");
    expect(sanitizeSubject("Drill\nBcc: attacker@evil.com")).toBe("Drill Bcc: attacker@evil.com");
  });
});

describe("formatPragueDateTime / formatPragueDate", () => {
  it("renders d MMM yyyy, HH:mm in Europe/Prague", () => {
    // 2026-09-15T08:05:00Z is 10:05 in Prague (CEST, UTC+2 in September).
    expect(formatPragueDateTime(new Date("2026-09-15T08:05:00Z"))).toBe("15 Sep 2026, 10:05");
  });

  it("rolls a late-UTC instant over to the next Prague day", () => {
    // 2026-09-27T23:15:00Z is 2026-09-28T01:15 in Prague (still CEST, UTC+2
    // — DST ends the last Sunday of October).
    const instant = new Date("2026-09-27T23:15:00Z");
    expect(formatPragueDateTime(instant)).toBe("28 Sep 2026, 01:15");
    expect(formatPragueDate(instant)).toBe("28 Sep 2026");
  });

  it("formatPragueDate omits the time", () => {
    expect(formatPragueDate(new Date("2026-09-15T08:05:00Z"))).toBe("15 Sep 2026");
  });

  it("renders a winter (CET, UTC+1) instant correctly", () => {
    // 2026-01-15T08:05:00Z is 09:05 in Prague (CET, UTC+1 in January —
    // outside CEST's DST window).
    expect(formatPragueDateTime(new Date("2026-01-15T08:05:00Z"))).toBe("15 Jan 2026, 09:05");
  });
});

describe("bookingRequestEmailTemplate", () => {
  const deadline = new Date("2026-09-27T23:15:00Z");

  it("includes the item title, the no-payment-yet notice, the Prague-formatted deadline, and a link", () => {
    const { subject, html } = bookingRequestEmailTemplate("Cordless Drill", deadline, SOME_LINK, null);

    expect(subject).toBe('New booking request for "Cordless Drill"');
    expect(html).toContain("No payment yet; the customer pays after you accept.");
    expect(html).not.toContain("hold");
    expect(html).toContain("28 Sep 2026, 01:15");
    expect(html).toContain(SOME_LINK);
  });

  it("escapes the item title in the body but keeps it literal in the subject", () => {
    const { subject, html } = bookingRequestEmailTemplate(XSS_TITLE, deadline, SOME_LINK, null);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("bookingRequestEmailTemplate preferred pickup", () => {
  const deadline = new Date("2026-09-27T23:15:00Z");

  it("shows the preferred day, formatted like other dates", () => {
    const { html } = bookingRequestEmailTemplate("Cordless Drill", deadline, SOME_LINK, "2026-11-05");
    expect(html).toContain("Preferred pickup: 5 Nov 2026");
    expect(html).not.toContain("to be agreed");
  });

  it("says the day is to be agreed when there is none", () => {
    const { html } = bookingRequestEmailTemplate("Cordless Drill", deadline, SOME_LINK, null);
    expect(html).toContain("Pickup day: to be agreed");
    expect(html).not.toContain("Preferred pickup:");
  });
});

describe("requestExpiredEmailTemplate", () => {
  it("includes the item title, the 24h window, and says nothing was charged", () => {
    const { subject, html } = requestExpiredEmailTemplate("Cordless Drill");

    expect(subject).toBe('Your booking request for "Cordless Drill" expired');
    expect(html).toContain("24 hours");
    expect(html).not.toContain("hold");
    expect(html).toContain("not charged");
  });

  it("escapes a malicious item title in the body only", () => {
    const { subject, html } = requestExpiredEmailTemplate(MALICIOUS_TITLE);
    expect(subject).toContain(MALICIOUS_TITLE);
    expect(html).not.toContain("<a href=x>");
  });
});

describe("lenderRequestExpiredEmailTemplate", () => {
  it("escapes a malicious item title in the body only", () => {
    const { subject, html } = lenderRequestExpiredEmailTemplate(MALICIOUS_TITLE);
    expect(subject).toContain(MALICIOUS_TITLE);
    expect(html).not.toContain("<a href=x>");
  });
});

describe("requestAcceptedEmailTemplate", () => {
  const deadline = new Date("2026-09-27T23:15:00Z");

  it("tells the customer to pay by the Prague-formatted deadline, with a pay link", () => {
    const { subject, html } = requestAcceptedEmailTemplate("Cordless Drill", deadline, SOME_LINK);
    expect(subject).toBe('Your booking request for "Cordless Drill" was accepted');
    expect(html).toContain("Please pay by 28 Sep 2026, 01:15");
    expect(html).toContain(SOME_LINK);
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = requestAcceptedEmailTemplate(XSS_TITLE, deadline, SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("bookingRejectedEmailTemplate", () => {
  it("uses declined-by-lender copy for reason 'declined'", () => {
    const { subject, html } = bookingRejectedEmailTemplate("Cordless Drill", "declined");
    expect(subject).toBe('Your booking request for "Cordless Drill" was declined');
    expect(html).toContain("<h1>Request declined</h1>");
    expect(html).toContain("The lender declined your request.");
  });

  it("uses another-request-accepted copy for reason 'other_request_accepted'", () => {
    const { html } = bookingRejectedEmailTemplate("Cordless Drill", "other_request_accepted");
    expect(html).toContain("The lender accepted another request for this item.");
  });

  it("uses withdrawn copy for reason 'item_withdrawn'", () => {
    const { html } = bookingRejectedEmailTemplate("Cordless Drill", "item_withdrawn");
    expect(html).toContain("The lender withdrew the item.");
  });

  it("escapes a malicious item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = bookingRejectedEmailTemplate(XSS_TITLE, "declined");
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("bookingCancelledEmailTemplate", () => {
  it("builds the subject from the item title", () => {
    const { subject, html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lender", "lender", false);
    expect(subject).toBe('Your booking for "Cordless Drill" was canceled');
    expect(html).toContain("the lender canceled it");
  });

  it("maps closeReason 'payment_expired' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "payment_expired", "lender", false);
    expect(html).toContain("the payment window passed");
  });

  it("maps closeReason 'handover_expired' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "handover_expired", "lender", false);
    expect(html).toContain("the handover didn&#39;t happen in time");
  });

  it("maps closeReason 'cancelled_by_lendly' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lendly", "lender", false);
    expect(html).toContain("Lendly canceled it");
  });

  it("says nothing about a charge to the lender when the booking wasn't charged", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lendly", "lender", false);
    expect(html).not.toContain("charged");
    expect(html).not.toContain("refund");
  });

  it("tells the customer of an uncharged booking that the card was not charged", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lender", "customer", false);
    expect(html).toContain("Your card was not charged.");
    expect(html).not.toContain("refund");
  });

  it("tells the customer of an already-charged booking that the charge will be refunded", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lendly", "customer", true);
    expect(html).toContain(
      "Your card was already charged for this rental. Lendly will refund the charge to your card.",
    );
  });

  it("tells the lender of an already-charged booking that there is no payout", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lendly", "lender", true);
    expect(html).toContain("The customer&#39;s payment will be refunded, so there is no payout for this booking.");
  });

  it("maps closeReason 'packet_cancelled_externally' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "packet_cancelled_externally", "lender", false);
    expect(html).toContain("the Packeta parcel was canceled");
  });

  it("maps closeReason 'cancelled_by_customer' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_customer", "lender", false);
    expect(html).toContain("the customer canceled it");
  });

  it("maps closeReason 'cancelled_by_lender' to friendly copy", () => {
    const { html } = bookingCancelledEmailTemplate("Cordless Drill", "cancelled_by_lender", "lender", false);
    expect(html).toContain("the lender canceled it");
  });

  it("escapes a malicious item title in the body only", () => {
    const { subject, html } = bookingCancelledEmailTemplate(MALICIOUS_TITLE, "cancelled_by_lender", "lender", false);
    expect(subject).toContain(MALICIOUS_TITLE);
    expect(html).not.toContain("<a href=x>");
  });
});

describe("paymentReceivedLenderEmailTemplate", () => {
  const deadline = new Date("2026-09-27T23:15:00Z");

  it("box_fitting: tells the lender to download the label and use a Z-BOX", () => {
    const { subject, html } = paymentReceivedLenderEmailTemplate("Cordless Drill", deadline, "box_fitting", SOME_LINK);
    expect(subject).toBe('Time to hand over "Cordless Drill"');
    expect(html).toContain("Download the label");
    expect(html).toContain("Z-BOX");
    expect(html).not.toContain("meet the customer");
    expect(html).toContain("28 Sep 2026, 01:15");
  });

  it("oversized_hazmat: tells the lender to meet the customer in person", () => {
    const { html } = paymentReceivedLenderEmailTemplate("Cordless Drill", deadline, "oversized_hazmat", SOME_LINK);
    expect(html.toLowerCase()).toContain("in person");
    expect(html).not.toContain("Z-BOX");
    expect(html).toContain("both confirm the handover in Lendly within 10 minutes");
  });

  it("box_fitting: does not mention the two-party confirmation", () => {
    const { html } = paymentReceivedLenderEmailTemplate("Cordless Drill", deadline, "box_fitting", SOME_LINK);
    expect(html).not.toContain("within 10 minutes");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = paymentReceivedLenderEmailTemplate(XSS_TITLE, deadline, "box_fitting", SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("paymentReceivedCustomerEmailTemplate", () => {
  it("box_fitting: says the amount is reserved and charged at the Packeta drop-off", () => {
    const { subject, html } = paymentReceivedCustomerEmailTemplate("Cordless Drill", 450, "box_fitting", SOME_LINK);
    expect(subject).toBe('Payment confirmed for "Cordless Drill"');
    expect(html).toContain("450 Kč");
    expect(html).toContain("reserved");
    expect(html).toContain("charged when the lender drops the parcel off with Packeta");
  });

  it("oversized_hazmat: says both parties confirm in Lendly within 10 minutes and the card is charged then", () => {
    const { html } = paymentReceivedCustomerEmailTemplate("Cordless Drill", 450, "oversized_hazmat", SOME_LINK);
    expect(html).toContain("both confirm the handover in Lendly within 10 minutes");
    expect(html).toContain("your card is charged then");
    expect(html).not.toContain("Packeta");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = paymentReceivedCustomerEmailTemplate(XSS_TITLE, 450, "box_fitting", SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("paymentExpiredCustomerEmailTemplate / paymentExpiredLenderEmailTemplate", () => {
  it("customer: says the booking was canceled and the card was not charged", () => {
    const { subject, html } = paymentExpiredCustomerEmailTemplate("Cordless Drill");
    expect(subject).toContain("payment window passed");
    expect(html).toContain("not charged");
  });

  it("lender: says the item is available again", () => {
    const { subject, html } = paymentExpiredLenderEmailTemplate("Cordless Drill");
    expect(subject).toContain("didn't pay in time");
    expect(html).toContain("available again");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = paymentExpiredCustomerEmailTemplate(XSS_TITLE);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("handoverExpiredCustomerEmailTemplate / handoverExpiredLenderEmailTemplate", () => {
  it("customer: neutral copy, not charged", () => {
    const { html } = handoverExpiredCustomerEmailTemplate("Cordless Drill");
    expect(html).toContain("didn't happen in time");
    expect(html).toContain("You were not charged");
    expect(html).not.toMatch(/lender|Packeta/i);
  });

  it("lender: neutral copy, item available again", () => {
    const { html } = handoverExpiredLenderEmailTemplate("Cordless Drill");
    expect(html).toContain("didn't happen in time");
    expect(html).toContain("available again");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = handoverExpiredCustomerEmailTemplate(XSS_TITLE);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("rentalStartedCustomerEmailTemplate / rentalStartedLenderEmailTemplate", () => {
  const dueAt = new Date("2026-09-27T23:15:00Z");

  it("customer: says the rental started and gives the Prague due date", () => {
    const { subject, html } = rentalStartedCustomerEmailTemplate("Cordless Drill", dueAt, SOME_LINK);
    expect(subject).toContain("has started");
    expect(html).toContain("due back by 28 Sep 2026, 01:15");
  });

  it("lender: confirms handover and gives the Prague due date", () => {
    const { subject, html } = rentalStartedLenderEmailTemplate("Cordless Drill", dueAt, SOME_LINK);
    expect(subject).toContain("Handover confirmed");
    expect(html).toContain("due back by 28 Sep 2026, 01:15");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = rentalStartedCustomerEmailTemplate(XSS_TITLE, dueAt, SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });

  it("both point to Report a problem on the booking page", () => {
    const customer = rentalStartedCustomerEmailTemplate(
      "Cordless Drill",
      new Date("2026-10-08T10:00:00Z"),
      "https://x/my-bookings?booking=b1",
    );
    const lender = rentalStartedLenderEmailTemplate(
      "Cordless Drill",
      new Date("2026-10-08T10:00:00Z"),
      "https://x/my-bookings?booking=b1",
    );
    expect(customer.html).toContain("Report a problem");
    expect(customer.html).toContain("https://x/my-bookings?booking=b1");
    expect(lender.html).toContain("Report a problem");
  });
});

describe("dueReminderEmailTemplate", () => {
  const dueAt = new Date("2026-09-27T23:15:00Z");

  it("reminds the customer of the Prague due date", () => {
    const { subject, html } = dueReminderEmailTemplate("Cordless Drill", dueAt, SOME_LINK);
    expect(subject).toContain("due back soon");
    expect(html).toContain("28 Sep 2026, 01:15");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = dueReminderEmailTemplate(XSS_TITLE, dueAt, SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("overdueCustomerEmailTemplate / overdueLenderEmailTemplate", () => {
  const dueAt = new Date("2026-09-27T23:15:00Z");

  it("customer: says it's overdue as of the Prague due date", () => {
    const { subject, html } = overdueCustomerEmailTemplate("Cordless Drill", dueAt, SOME_LINK);
    expect(subject).toContain("overdue");
    expect(html).toContain("28 Sep 2026, 01:15");
    expect(html).toContain("as soon as possible");
  });

  it("lender: says the customer's rental is overdue", () => {
    const { subject, html } = overdueLenderEmailTemplate("Cordless Drill", dueAt, SOME_LINK);
    expect(subject).toContain("overdue");
    expect(html).toContain("customer's rental");
    expect(html).toContain("Lendly will step in if it isn't returned soon.");
  });

  it("escapes the item title in the body, keeps it literal (minus CR/LF) in the subject", () => {
    const { subject, html } = overdueCustomerEmailTemplate(XSS_TITLE, dueAt, SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

describe("returnArrivedEmailTemplate", () => {
  it("gives the Z-BOX name and the Prague-formatted stored-until date", () => {
    const storedUntil = new Date("2026-09-27T23:15:00Z");
    const { subject, html } = returnArrivedEmailTemplate(
      "Cordless Drill",
      "Brno, Zvonařka Z-BOX",
      storedUntil,
      SOME_LINK,
    );
    expect(subject).toContain("waiting for you");
    expect(html).toContain("Brno, Zvonařka Z-BOX");
    expect(html).toContain("by 28 Sep 2026");
    // The hold period follows the collect-by date; no second, conflicting window.
    expect(html).toContain("holds it until then");
    expect(html).not.toContain("2 days");
  });

  it("falls back to 'within 2 days' when storedUntil is null", () => {
    const { html } = returnArrivedEmailTemplate("Cordless Drill", "Brno, Zvonařka Z-BOX", null, SOME_LINK);
    expect(html).toContain("collect it within 2 days");
  });

  it("escapes the item title and Z-BOX name in the body, keeps the title literal (minus CR/LF) in the subject", () => {
    const { subject, html } = returnArrivedEmailTemplate(XSS_TITLE, XSS_TITLE, null, SOME_LINK);
    expect(subject).toContain(XSS_TITLE);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain(escapeHtml(XSS_TITLE));
  });
});

const ADMIN_LINK = "https://app.example.com/admin";

describe("needsAttentionAdminEmailTemplate", () => {
  it("links to the admin page", () => {
    const { html } = needsAttentionAdminEmailTemplate("b1", "capture_failed", null, ADMIN_LINK);
    expect(html).toContain(`href="${ADMIN_LINK}"`);
  });

  it("includes the booking id and reason", () => {
    const { subject, html } = needsAttentionAdminEmailTemplate(
      "booking-123",
      "capture failed after reconcile retries",
      null,
      ADMIN_LINK,
    );
    expect(subject).toContain("booking-123");
    expect(subject).toContain("capture failed after reconcile retries");
    expect(html).toContain("booking-123");
    expect(html).toContain("capture failed after reconcile retries");
  });

  it("strips CR/LF from the subject but escapes the reason in the body", () => {
    const reason = "weird <b>reason</b>\r\nBcc: attacker@evil.com";
    const { subject, html } = needsAttentionAdminEmailTemplate("booking-123", reason, null, ADMIN_LINK);
    expect(subject).not.toMatch(/[\r\n]/);
    expect(html).not.toContain("<b>reason</b>");
    expect(html).toContain(escapeHtml(reason));
  });

  it("includes the reporter's message, escaped", () => {
    const { html } = needsAttentionAdminEmailTemplate("b1", "reported_by_customer", "<b>never</b> arrived", ADMIN_LINK);
    expect(html).toContain("&lt;b&gt;never&lt;/b&gt; arrived");
    expect(html).not.toContain("<b>never</b>");
  });

  it("omits the message paragraph when there is none", () => {
    const { html } = needsAttentionAdminEmailTemplate("b1", "capture_failed", null, ADMIN_LINK);
    expect(html).not.toContain("Message from");
  });
});

describe("does not escape links we generate ourselves", () => {
  it("verification link", () => {
    const link = "http://localhost:4200/verify-email?token=abc123";
    const { html } = verificationEmailTemplate(link);
    expect(html).toContain(`href="${link}"`);
  });
});

describe("rentalCompletedCustomerEmailTemplate", () => {
  it("says the rental is closed, thanks the customer and links the booking", () => {
    const { subject, html } = rentalCompletedCustomerEmailTemplate("Drill", SOME_LINK);
    expect(subject).toBe('Your rental of "Drill" is complete');
    expect(html).toContain("Thanks for using Lendly");
    expect(html).toContain(SOME_LINK);
  });

  it("invites the customer to rate the rental via the booking link", () => {
    const { html } = rentalCompletedCustomerEmailTemplate("Drill", SOME_LINK);
    expect(html).toContain(`How was it? <a href="${SOME_LINK}">Rate this rental</a>`);
    expect(html).not.toContain("View booking");
  });

  it("escapes the item title in the body and keeps the subject plain", () => {
    const { subject, html } = rentalCompletedCustomerEmailTemplate(XSS_TITLE, SOME_LINK);
    expect(html).not.toContain("<b>Drill</b>");
    expect(html).toContain("&lt;b&gt;Drill&lt;/b&gt; &amp; Bob&#39;s Tool");
    expect(subject).toContain("<b>Drill</b> & Bob's Tool");
  });
});

describe("rentalCompletedLenderEmailTemplate", () => {
  it("says the payout of the given amount has been sent", () => {
    const { subject, html } = rentalCompletedLenderEmailTemplate("Drill", 450, true, SOME_LINK);
    expect(subject).toBe('Rental of "Drill" is complete');
    expect(html).toContain("450 Kč");
    expect(html).toContain("has been sent");
    expect(html).not.toContain("Payout delayed");
    expect(html).toContain(SOME_LINK);
  });

  it("says the payout is delayed and Lendly is on it when the transfer did not go through", () => {
    const { html } = rentalCompletedLenderEmailTemplate("Drill", 450, false, SOME_LINK);
    expect(html).toContain("Payout delayed — Lendly is on it");
    expect(html).not.toContain("has been sent");
  });

  it("escapes the item title", () => {
    const { subject, html } = rentalCompletedLenderEmailTemplate(MALICIOUS_TITLE, 100, true, SOME_LINK);
    expect(html).not.toContain("<a href=x>");
    expect(subject).not.toContain("&lt;");
  });
});
