import type {
  PaymentProvider,
  CreateCheckoutSessionInput,
  CheckoutSession,
  CheckoutSessionState,
  CreateTransferInput,
  ConnectAccountState,
  PaymentWebhookEvent,
} from "./payment-provider.js";

interface FakeSession {
  paymentIntentId: string;
  // Sessions the customer explicitly paid (completeSession).
  authorized: boolean;
  expired: boolean;
}

function fakeCheckoutUrl(sessionId: string): string {
  return `https://checkout.fake/${sessionId}`;
}

export class FakePaymentProvider implements PaymentProvider {
  // autoAuthorize (default true): every unexpired session counts as paid, so tests can go straight
  // from checkout to confirm-payment. Set false to model an open session and pay it with completeSession().
  // Like Stripe: a paid session can't be expired; only an open one has a url; only a paid one has a PaymentIntent.
  autoAuthorize = true;
  readonly sessions = new Map<string, FakeSession>();
  readonly createdSessions: CreateCheckoutSessionInput[] = [];
  readonly expireCalls: string[] = [];
  readonly canceledIntents = new Set<string>();
  readonly capturedIntents = new Map<string, string>(); // paymentIntentId -> chargeId
  readonly transfers: CreateTransferInput[] = [];
  private readonly transferIdsByBooking = new Map<string, string>();
  readonly accounts = new Map<string, ConnectAccountState>();
  private failures = new Map<string, Error>();
  private counter = 0;

  failNext(method: keyof PaymentProvider, error: Error = new Error(`fake ${method} failure`)): void {
    this.failures.set(method, error);
  }

  private maybeFail(method: keyof PaymentProvider): void {
    const error = this.failures.get(method);
    if (error) {
      this.failures.delete(method);
      throw error;
    }
  }

  private next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_fake_${this.counter}`;
  }

  // The customer pays the session on the (fake) Stripe page.
  completeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown fake session ${sessionId}`);
    if (session.expired) throw new Error(`fake session ${sessionId} is expired and can't be completed`);
    session.authorized = true;
  }

  sessionStatus(sessionId: string): "open" | "complete" | "expired" {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown fake session ${sessionId}`);
    if (session.authorized || (!session.expired && this.autoAuthorize)) return "complete";
    return session.expired ? "expired" : "open";
  }

  setPayoutsEnabled(accountId: string, payoutsEnabled: boolean): void {
    this.accounts.set(accountId, { id: accountId, payoutsEnabled });
  }

  async createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSession> {
    this.maybeFail("createCheckoutSession");
    const id = this.next("cs");
    this.createdSessions.push(input);
    this.sessions.set(id, {
      paymentIntentId: this.next("pi"),
      authorized: false,
      expired: false,
    });
    return { id, url: fakeCheckoutUrl(id) };
  }

  async retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionState> {
    this.maybeFail("retrieveCheckoutSession");
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown fake session ${sessionId}`);
    const status = this.sessionStatus(sessionId);
    if (status !== "complete") {
      return {
        id: sessionId,
        status,
        url: status === "open" ? fakeCheckoutUrl(sessionId) : null,
        paymentIntentId: null,
        paymentIntentStatus: null,
      };
    }
    let paymentIntentStatus = "requires_capture";
    if (this.canceledIntents.has(session.paymentIntentId)) paymentIntentStatus = "canceled";
    else if (this.capturedIntents.has(session.paymentIntentId)) paymentIntentStatus = "succeeded";
    return { id: sessionId, status, url: null, paymentIntentId: session.paymentIntentId, paymentIntentStatus };
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    this.expireCalls.push(sessionId);
    this.maybeFail("expireCheckoutSession");
    const session = this.sessions.get(sessionId);
    if (!session) return;
    // Mirrors Stripe: only an open session can be expired.
    if (session.authorized) throw new Error(`fake expireCheckoutSession: session ${sessionId} is already complete`);
    if (session.expired) throw new Error(`fake expireCheckoutSession: session ${sessionId} is already expired`);
    session.expired = true;
  }

  async capturePaymentIntent(paymentIntentId: string): Promise<{ chargeId: string }> {
    this.maybeFail("capturePaymentIntent");
    const existing = this.capturedIntents.get(paymentIntentId);
    if (existing) return { chargeId: existing };
    // Mirrors real Stripe: a canceled PaymentIntent can never be captured.
    if (this.canceledIntents.has(paymentIntentId)) {
      throw new Error(`fake capturePaymentIntent: PaymentIntent ${paymentIntentId} is canceled and cannot be captured`);
    }
    const chargeId = this.next("ch");
    this.capturedIntents.set(paymentIntentId, chargeId);
    return { chargeId };
  }

  async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
    this.maybeFail("cancelPaymentIntent");
    // Canceling an already-canceled intent is a no-op, like the real provider.
    if (this.canceledIntents.has(paymentIntentId)) return;
    // Mirrors real Stripe: a captured/succeeded PaymentIntent can never be canceled.
    if (this.capturedIntents.has(paymentIntentId)) {
      throw new Error(
        `fake cancelPaymentIntent: PaymentIntent ${paymentIntentId} is already captured and cannot be canceled`,
      );
    }
    this.canceledIntents.add(paymentIntentId);
  }

  async createTransfer(input: CreateTransferInput): Promise<{ transferId: string }> {
    this.maybeFail("createTransfer");
    // Mirrors StripePaymentProvider: a booking's earlier transfer is returned, not repeated.
    const existing = this.transferIdsByBooking.get(input.bookingId);
    if (existing) return { transferId: existing };
    this.transfers.push(input);
    const transferId = this.next("tr");
    this.transferIdsByBooking.set(input.bookingId, transferId);
    return { transferId };
  }

  async createConnectAccount(): Promise<{ accountId: string }> {
    this.maybeFail("createConnectAccount");
    const accountId = this.next("acct");
    this.accounts.set(accountId, { id: accountId, payoutsEnabled: false });
    return { accountId };
  }

  async createAccountLink(accountId: string): Promise<{ url: string }> {
    this.maybeFail("createAccountLink");
    return { url: `https://connect.fake/onboarding/${accountId}` };
  }

  async retrieveConnectAccount(accountId: string): Promise<ConnectAccountState> {
    this.maybeFail("retrieveConnectAccount");
    return this.accounts.get(accountId) ?? { id: accountId, payoutsEnabled: false };
  }

  // Test convention: header "stripe-signature: valid-signature", body JSON { id, type, data: { object } }.
  constructWebhookEvent(rawBody: Buffer, signature: string): PaymentWebhookEvent {
    if (signature !== "valid-signature") throw new Error("Invalid signature");
    const parsed = JSON.parse(rawBody.toString("utf8")) as {
      id: string;
      type: string;
      data: { object: Record<string, unknown> };
    };
    return { id: parsed.id, type: parsed.type, object: parsed.data.object };
  }
}
