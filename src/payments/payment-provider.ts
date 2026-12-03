export interface CreateCheckoutSessionInput {
  bookingId: string;
  itemTitle: string;
  amountCzk: number;
  customerEmail: string;
  successUrl: string;
  cancelUrl: string;
  // The booking's payment deadline. Providers clamp it to what they accept
  // (Stripe: 30 min to 24 h from now).
  expiresAt: Date;
}

export interface CheckoutSession {
  id: string;
  url: string;
}

type CheckoutSessionStatus = "open" | "complete" | "expired";

export interface CheckoutSessionState {
  id: string;
  status: CheckoutSessionStatus;
  // Only an open session has a URL the customer can still pay at.
  url: string | null;
  paymentIntentId: string | null;
  // Stripe PaymentIntent status of the session's PI ("requires_capture" = authorized), null if no PI yet.
  paymentIntentStatus: string | null;
}

export interface CreateTransferInput {
  bookingId: string;
  amountCzk: number;
  destinationAccountId: string;
  chargeId: string;
}

export interface ConnectAccountState {
  id: string;
  payoutsEnabled: boolean;
}

export interface PaymentWebhookEvent {
  id: string;
  type: string;
  object: Record<string, unknown>;
}

export interface PaymentProvider {
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSession>;
  retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionState>;
  expireCheckoutSession(sessionId: string): Promise<void>;
  capturePaymentIntent(paymentIntentId: string, bookingId: string): Promise<{ chargeId: string }>;
  cancelPaymentIntent(paymentIntentId: string): Promise<void>;
  createTransfer(input: CreateTransferInput): Promise<{ transferId: string }>;
  createConnectAccount(email: string): Promise<{ accountId: string }>;
  createAccountLink(accountId: string): Promise<{ url: string }>;
  retrieveConnectAccount(accountId: string): Promise<ConnectAccountState>;
  constructWebhookEvent(rawBody: Buffer, signature: string): PaymentWebhookEvent;
}
