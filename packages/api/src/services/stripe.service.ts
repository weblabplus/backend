// ============================================================
// Stripe — πληρωμές ταμείου (Stripe Checkout).
//
// Το secret key διαβάζεται μόνο server-side (backend/.env.local ή env του
// Render) και δεν εκτίθεται ποτέ στο frontend. Η ροή είναι:
//   1. POST /api/finance/entries/:id/stripe/checkout → Stripe Checkout URL
//   2. Ο χρήστης πληρώνει στην Stripe σελίδα (κάρτα)
//   3. Επιστροφή στο frontend με ?stripe=success&session_id=... → verify
//      (ή webhook, αν έχει ρυθμιστεί STRIPE_WEBHOOK_SECRET)
// ============================================================

import Stripe from "stripe";
import { BOOT_STRIPE_SECRET_KEY, BOOT_STRIPE_WEBHOOK_SECRET } from "../env";

/** Ελάχιστη χρέωση Stripe σε EUR */
export const STRIPE_MIN_AMOUNT = 0.5;

let client: Stripe | null = null;
let clientKey = "";

/** Σφάλμα Stripe με κωδικό που επιστρέφεται στο frontend */
export class StripePaymentError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "StripePaymentError";
  }
}

/** Έχει ρυθμιστεί το STRIPE_SECRET_KEY; */
export function isStripeConfigured(): boolean {
  return Boolean(BOOT_STRIPE_SECRET_KEY);
}

/** Έχει ρυθμιστεί το webhook signing secret; */
export function isStripeWebhookConfigured(): boolean {
  return Boolean(BOOT_STRIPE_WEBHOOK_SECRET);
}

export function getStripeClient(): Stripe {
  if (!BOOT_STRIPE_SECRET_KEY) {
    throw new StripePaymentError(
      "STRIPE_NOT_CONFIGURED",
      "Το STRIPE_SECRET_KEY δεν έχει οριστεί στο περιβάλλον του API",
    );
  }

  if (!client || clientKey !== BOOT_STRIPE_SECRET_KEY) {
    client = new Stripe(BOOT_STRIPE_SECRET_KEY, {
      maxNetworkRetries: 2,
      timeout: 20000,
    });
    clientKey = BOOT_STRIPE_SECRET_KEY;
  }

  return client;
}

export interface FinanceCheckoutInput {
  entryId: string;
  doctorId?: string;
  partyName: string;
  description?: string;
  /** Ποσό σε EUR (όχι cents) */
  amount: number;
  /** Origin του frontend για success/cancel URLs (π.χ. https://app.example.com) */
  origin: string;
}

function trimOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

/** Δημιουργία Stripe Checkout Session για εξόφληση κίνησης ταμείου */
export async function createFinanceCheckoutSession(
  input: FinanceCheckoutInput,
): Promise<Stripe.Checkout.Session> {
  const stripe = getStripeClient();

  if (!Number.isFinite(input.amount) || input.amount < STRIPE_MIN_AMOUNT) {
    throw new StripePaymentError(
      "AMOUNT_TOO_SMALL",
      `Το ελάχιστο ποσό πληρωμής με κάρτα είναι ${STRIPE_MIN_AMOUNT.toFixed(2)} €`,
    );
  }

  const origin = trimOrigin(input.origin);
  const metadata: Record<string, string> = {
    kind: "finance_payment",
    financeEntryId: input.entryId,
  };
  if (input.doctorId) metadata.doctorId = input.doctorId;

  const productName =
    `Εξόφληση — ${input.partyName}`.trim().slice(0, 120) || "Εξόφληση ταμείου";
  const productDescription =
    (input.description || "").trim().slice(0, 400) || undefined;

  return stripe.checkout.sessions.create({
    mode: "payment",
    locale: "el",
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: "eur",
          unit_amount: Math.round(input.amount * 100),
          product_data: {
            name: productName,
            ...(productDescription ? { description: productDescription } : {}),
          },
        },
      },
    ],
    client_reference_id: input.entryId,
    metadata,
    payment_intent_data: { metadata },
    success_url: `${origin}/finance?stripe=success&entry=${encodeURIComponent(
      input.entryId,
    )}&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/finance?stripe=cancel&entry=${encodeURIComponent(input.entryId)}`,
  });
}

/** Ανάκτηση Checkout Session (για επαλήθευση μετά την επιστροφή από Stripe) */
export async function retrieveFinanceCheckoutSession(
  sessionId: string,
): Promise<Stripe.Checkout.Session> {
  return getStripeClient().checkout.sessions.retrieve(sessionId);
}

/** Απόδειξη πληρωμής (receipt_url) από το PaymentIntent — best effort */
export async function getPaymentReceiptUrl(
  paymentIntentId: string,
): Promise<string | undefined> {
  try {
    const intent = await getStripeClient().paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    });
    const charge = intent.latest_charge;
    if (charge && typeof charge === 'object' && charge.receipt_url) {
      return charge.receipt_url;
    }
  } catch (error: any) {
    console.warn('Stripe receipt lookup failed:', error?.message || error);
  }
  return undefined;
}

/** Επαλήθευση υπογραφής webhook και επιστροφή του event */
export function constructStripeWebhookEvent(
  rawBody: Buffer | string,
  signature: string,
): Stripe.Event {
  if (!BOOT_STRIPE_WEBHOOK_SECRET) {
    throw new StripePaymentError(
      "STRIPE_WEBHOOK_NOT_CONFIGURED",
      "Το STRIPE_WEBHOOK_SECRET δεν έχει οριστεί στο περιβάλλον του API",
    );
  }
  return getStripeClient().webhooks.constructEvent(
    rawBody,
    signature,
    BOOT_STRIPE_WEBHOOK_SECRET,
  );
}

/** Μετάφραση σφάλματος Stripe σε { code, message } για απάντηση HTTP */
export function describeStripeError(error: unknown): {
  code: string;
  message: string;
} {
  if (error instanceof StripePaymentError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Stripe.errors.StripeError) {
    return {
      code: error.code || "STRIPE_ERROR",
      message: error.userMessage || error.message || "Σφάλμα Stripe",
    };
  }
  return {
    code: "STRIPE_ERROR",
    message: (error as any)?.message || "Σφάλμα επικοινωνίας με το Stripe",
  };
}
