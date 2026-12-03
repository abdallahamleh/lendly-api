import { describe, it, expect, vi, beforeEach } from "vitest";

const mockSend = vi.fn();
vi.mock("resend", () => {
  return {
    Resend: vi.fn().mockImplementation(function () {
      return {
        emails: { send: mockSend },
      };
    }),
  };
});

// sendNeedsAttentionAdminEmail reads env.ADMIN_ALERT_EMAIL directly (matching the
// rest of mailer.ts, which reads env.FRONTEND_URL directly rather than
// taking it as a param), so exercising both the "unset" and "set" branches
// means mocking env.js — same pattern as
// payments/default-payment-provider.spec.ts.
const mockEnv = vi.hoisted(() => ({
  FRONTEND_URL: "http://localhost:4200",
  ADMIN_ALERT_EMAIL: undefined as string | undefined,
  NODE_ENV: "test",
  RESEND_API_KEY: "",
}));

vi.mock("../env.js", () => ({
  env: mockEnv,
}));

import {
  ConsoleMailer,
  ResendMailer,
  createDefaultMailer,
  fireAndForget,
  sendBookingRequestEmail,
  sendNeedsAttentionAdminEmail,
  type Mailer,
} from "./mailer.js";

describe("ConsoleMailer", () => {
  it("logs the email instead of sending it", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const mailer = new ConsoleMailer();

    await mailer.sendEmail("a@b.com", "Test Subject", "<p>Hi</p>");

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("a@b.com"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Test Subject"));
    logSpy.mockRestore();
  });
});

describe("ResendMailer", () => {
  beforeEach(() => {
    mockSend.mockReset();
  });

  it("calls the Resend SDK with the right params", async () => {
    mockSend.mockResolvedValue({ data: { id: "abc" }, error: null });
    const mailer = new ResendMailer("fake-key", "Lendly <no-reply@mail.lendlyrental.eu>");

    await mailer.sendEmail("a@b.com", "Test Subject", "<p>Hi</p>");

    expect(mockSend).toHaveBeenCalledWith({
      from: "Lendly <no-reply@mail.lendlyrental.eu>",
      to: "a@b.com",
      subject: "Test Subject",
      html: "<p>Hi</p>",
    });
  });

  it("throws when Resend returns an error, so the caller can catch it", async () => {
    mockSend.mockResolvedValue({
      data: null,
      error: { message: "Invalid API key", statusCode: 401, name: "invalid_api_key" },
    });
    const mailer = new ResendMailer("bad-key", "Lendly <no-reply@mail.lendlyrental.eu>");

    await expect(mailer.sendEmail("a@b.com", "Test Subject", "<p>Hi</p>")).rejects.toThrow("Invalid API key");
  });
});

describe("sendNeedsAttentionAdminEmail", () => {
  function fakeMailer(): Mailer & { sendEmail: ReturnType<typeof vi.fn> } {
    return { sendEmail: vi.fn().mockResolvedValue(undefined) };
  }

  beforeEach(() => {
    mockEnv.ADMIN_ALERT_EMAIL = undefined;
  });

  it("only logs, without throwing, when ADMIN_ALERT_EMAIL is unset", async () => {
    const mailer = fakeMailer();
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(sendNeedsAttentionAdminEmail(mailer, "booking-123", "capture failed")).resolves.toBeUndefined();

    expect(mailer.sendEmail).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("booking-123"));
    logSpy.mockRestore();
  });

  it("sends to ADMIN_ALERT_EMAIL when it is set", async () => {
    mockEnv.ADMIN_ALERT_EMAIL = "admin@example.com";
    const mailer = fakeMailer();

    await sendNeedsAttentionAdminEmail(mailer, "booking-123", "capture failed");

    expect(mailer.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html] = mailer.sendEmail.mock.calls[0]!;
    expect(to).toBe("admin@example.com");
    expect(subject).toContain("booking-123");
    expect(html).toContain("capture failed");
  });

  it("passes the reporter's message into the admin alert email", async () => {
    mockEnv.ADMIN_ALERT_EMAIL = "admin@example.com";
    const mailer = fakeMailer();

    await sendNeedsAttentionAdminEmail(mailer, "booking-123", "reported_by_lender", "It came back broken");

    const [, , html] = mailer.sendEmail.mock.calls[0]!;
    expect(html).toContain("It came back broken");
  });
});

describe("lender booking links", () => {
  it("point straight to My bookings, deep-linked to the booking", async () => {
    const mailer = { sendEmail: vi.fn().mockResolvedValue(undefined) };

    await sendBookingRequestEmail(
      mailer,
      "lender@example.com",
      "Cordless Drill",
      new Date("2026-10-12T10:00:00Z"),
      "booking-123",
      null,
    );

    const html = mailer.sendEmail.mock.calls[0]![2] as string;
    expect(html).toContain("http://localhost:4200/my-bookings?booking=booking-123");
    expect(html).not.toContain("/orders");
  });
});

describe("createDefaultMailer", () => {
  it("uses the console mailer under NODE_ENV=test without the RESEND_API_KEY warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(createDefaultMailer()).toBeInstanceOf(ConsoleMailer);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("warns when RESEND_API_KEY is missing outside tests", () => {
    mockEnv.NODE_ENV = "development";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(createDefaultMailer()).toBeInstanceOf(ConsoleMailer);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("RESEND_API_KEY not set"));
    warnSpy.mockRestore();
    mockEnv.NODE_ENV = "test";
  });
});

describe("fireAndForget", () => {
  it("logs a failed send instead of throwing", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fireAndForget(Promise.reject(new Error("boom")), "welcome");
    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith("[mailer] Failed to send welcome email:", expect.any(Error)),
    );
    errorSpy.mockRestore();
  });
});
