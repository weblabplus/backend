// ============================================================
// Viva Payments — πληρωμές ταμείου (Smart Checkout v2).
//
// Τα credentials διαβάζονται μόνο server-side (backend/.env.local ή env του
// Render) και δεν εκτίθενται ποτέ στο frontend. Η ροή είναι:
//   1. POST /api/finance/entries/:id/viva/checkout → orderCode + URL Smart Checkout
//   2. Ο χρήστης πληρώνει στη σελίδα της Viva (κάρτα)
//   3. Επιστροφή στο frontend με ?viva=success&entry=...&t=<transactionId>&s=<orderCode>
//      → verify (ή webhook) που επιβεβαιώνει τη συναλλαγή server-to-server.
// ============================================================

import {
  BOOT_VIVA_API_KEY,
  BOOT_VIVA_CLIENT_ID,
  BOOT_VIVA_CLIENT_SECRET,
  BOOT_VIVA_ENVIRONMENT,
  BOOT_VIVA_MERCHANT_ID,
  BOOT_VIVA_SOURCE_CODE,
} from '../env';
import { dbService, type ReferenceCenter } from '../db/db.service';

/** Ελάχιστο ποσό χρέωσης κάρτας σε EUR */
export const VIVA_MIN_AMOUNT = 0.5;

/** Χρονικό όριο ολοκλήρωσης της πληρωμής στη σελίδα της Viva (δευτερόλεπτα) */
const PAYMENT_TIMEOUT_SECONDS = 1800;

const HOSTS = {
  demo: {
    api: 'https://demo-api.vivapayments.com',
    accounts: 'https://demo-accounts.vivapayments.com',
    web: 'https://demo.vivapayments.com',
  },
  live: {
    api: 'https://api.vivapayments.com',
    accounts: 'https://accounts.vivapayments.com',
    web: 'https://www.vivapayments.com',
  },
} as const;

export type VivaEnvironment = keyof typeof HOSTS;

/** Σφάλμα Viva με κωδικό που επιστρέφεται στο frontend */
export class VivaPaymentError extends Error {
  constructor(
    public code: string,
    message: string,
    public httpStatus?: number,
  ) {
    super(message);
    this.name = 'VivaPaymentError';
  }
}

/** Πλήρης διαμόρφωση Viva (global env ή per-center από τα κέντρα αναφοράς) */
export interface VivaConfig {
  environment: VivaEnvironment;
  clientId: string;
  clientSecret: string;
  merchantId: string;
  apiKey: string;
  sourceCode: string;
}

function runtimeEnvValue(key: string, fallback: string): string {
  const raw = process.env[key];
  return (raw !== undefined ? raw : fallback).trim();
}

export function getVivaEnvironment(): VivaEnvironment {
  const raw = runtimeEnvValue('VIVA_ENVIRONMENT', BOOT_VIVA_ENVIRONMENT || 'demo').toLowerCase();
  return raw === 'live' ? 'live' : 'demo';
}

/** Public URL του frontend για το redirect μετά την επιστροφή από Viva */
export function getVivaFrontendUrl(): string {
  const raw = (process.env.VIVA_FRONTEND_URL || process.env.WEB_ORIGIN || 'http://localhost:3000').trim();
  return raw.replace(/\/+$/, '') || 'http://localhost:3000';
}

/**
 * Ρυθμίσεις Viva της πλατφόρμας (fallback για κέντρα χωρίς δικά τους κλειδιά).
 * Διαβάζονται δυναμικά από τα env vars ώστε οι αλλαγές από admin → Ρυθμίσεις
 * να ισχύουν άμεσα χωρίς restart.
 */
export function getGlobalVivaConfig(): VivaConfig {
  return {
    environment: getVivaEnvironment(),
    clientId: runtimeEnvValue('VIVA_CLIENT_ID', BOOT_VIVA_CLIENT_ID),
    clientSecret: runtimeEnvValue('VIVA_CLIENT_SECRET', BOOT_VIVA_CLIENT_SECRET),
    merchantId: runtimeEnvValue('VIVA_MERCHANT_ID', BOOT_VIVA_MERCHANT_ID),
    apiKey: runtimeEnvValue('VIVA_API_KEY', BOOT_VIVA_API_KEY),
    sourceCode: runtimeEnvValue('VIVA_SOURCE_CODE', BOOT_VIVA_SOURCE_CODE),
  };
}

function trimmedConfigValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Επαρκεί η διαμόρφωση για Smart Checkout (OAuth2 client credentials); */
export function isVivaConfigComplete(config: VivaConfig | null | undefined): boolean {
  return Boolean(config && config.clientId && config.clientSecret);
}

/**
 * Ρυθμίσεις Viva για ένα κέντρο αναφοράς.
 * Επιστρέφει null αν το κέντρο δεν έχει δικά του Viva credentials (→ global fallback).
 */
export function getVivaConfigFromCenter(
  center: ReferenceCenter | null | undefined,
  fallback: VivaConfig = getGlobalVivaConfig(),
): VivaConfig | null {
  if (!center) return null;
  const cfg = center.config || {};
  const clientId = trimmedConfigValue(cfg.vivaClientId);
  const clientSecret = trimmedConfigValue(cfg.vivaClientSecret);
  if (!clientId || !clientSecret) return null;

  const envRaw = trimmedConfigValue(cfg.vivaEnvironment).toLowerCase();
  const environment: VivaEnvironment =
    envRaw === 'live' ? 'live' : envRaw === 'demo' ? 'demo' : fallback.environment;

  return {
    environment,
    clientId,
    clientSecret,
    merchantId: trimmedConfigValue(cfg.vivaMerchantId) || fallback.merchantId,
    apiKey: trimmedConfigValue(cfg.vivaApiKey) || fallback.apiKey,
    sourceCode: trimmedConfigValue(cfg.vivaSourceCode) || fallback.sourceCode,
  };
}

/** Όλα τα ενεργά Viva configs: global (αν υπάρχει) + όσα κέντρα έχουν δικά τους κλειδιά */
export async function getAllVivaConfigs(): Promise<VivaConfig[]> {
  const global = getGlobalVivaConfig();
  const configs: VivaConfig[] = [];
  const seen = new Set<string>();
  const add = (config: VivaConfig | null | undefined) => {
    if (!isVivaConfigComplete(config)) return;
    const key = `${config!.environment}|${config!.clientId}|${config!.merchantId}`;
    if (seen.has(key)) return;
    seen.add(key);
    configs.push(config!);
  };

  add(global);
  try {
    const centers = await dbService.listReferenceCenters();
    for (const center of centers) {
      add(getVivaConfigFromCenter(center, global));
    }
  } catch (error: any) {
    console.warn('Viva configs lookup failed:', error?.message || error);
  }
  return configs;
}

/** Υπάρχει έστω ένα ρυθμισμένο Viva config (global ή κέντρο); */
export async function hasVivaConfig(): Promise<boolean> {
  return (await getAllVivaConfigs()).length > 0;
}

/** Viva config για κίνηση ταμείου: κλειδιά κέντρου αναφοράς αν υπάρχουν, αλλιώς global */
export async function getVivaConfigForEntry(entry: {
  partyType?: string;
  partyId?: string;
  source?: { centerId?: string };
}): Promise<VivaConfig> {
  const global = getGlobalVivaConfig();
  const centerId =
    entry.partyType === 'reference_center' && entry.partyId
      ? entry.partyId
      : entry.source?.centerId;
  if (!centerId) return global;

  try {
    const center = await dbService.getReferenceCenter(centerId);
    const config = getVivaConfigFromCenter(center, global);
    if (config) return config;
  } catch (error: any) {
    console.warn('Viva center config lookup failed:', error?.message || error);
  }
  return global;
}

/** Έχει ρυθμιστεί το Smart Checkout (OAuth2 client credentials); */
export function isVivaConfigured(): boolean {
  const config = getGlobalVivaConfig();
  return Boolean(config.clientId && config.clientSecret);
}

/** Υπάρχουν credentials για το webhook verification key (global); */
export function isVivaWebhookConfigured(): boolean {
  const config = getGlobalVivaConfig();
  return isVivaConfigured() || Boolean(config.merchantId && config.apiKey);
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 20000,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new VivaPaymentError(
        'VIVA_TIMEOUT',
        'Το Viva δεν απάντησε εγκαίρως — δοκιμάστε ξανά.',
      );
    }
    throw new VivaPaymentError(
      'VIVA_NETWORK_ERROR',
      'Σφάλμα επικοινωνίας με το Viva.',
    );
  } finally {
    clearTimeout(timer);
  }
}

function pickVivaErrorMessage(body: any): string {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 300);
  const candidates = [
    body.message,
    body.Message,
    body.errorDescription,
    body.error_description,
    body.error,
    body.ErrorText,
    body.errorText,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300);
  }
  if (Array.isArray(body.Errors) && body.Errors.length > 0) {
    const first = body.Errors[0];
    if (typeof first === 'string') return first;
    if (first?.Message) return String(first.Message);
  }
  return '';
}

/** OAuth2 access token (client_credentials) με cache ανά config μέχρι τη λήξη του */
export async function getVivaAccessToken(
  config: VivaConfig = getGlobalVivaConfig(),
): Promise<string> {
  if (!isVivaConfigComplete(config)) {
    throw new VivaPaymentError(
      'VIVA_NOT_CONFIGURED',
      'Δεν είναι ρυθμισμένα Viva credentials (client id / client secret)',
    );
  }

  const environment = config.environment;
  const cacheKey = `${environment}|${config.clientId}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }

  const basic = Buffer.from(
    `${config.clientId}:${config.clientSecret}`,
    'utf8',
  ).toString('base64');

  const res = await fetchWithTimeout(
    `${HOSTS[environment].accounts}/connect/token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basic}`,
        Accept: 'application/json',
      },
      body: 'grant_type=client_credentials',
    },
    15000,
  );

  const text = await res.text().catch(() => '');
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok || typeof data?.access_token !== 'string' || !data.access_token) {
    const detail = pickVivaErrorMessage(data) || text.slice(0, 200);
    throw new VivaPaymentError(
      res.status === 400 || res.status === 401 ? 'VIVA_AUTH_ERROR' : 'VIVA_TOKEN_ERROR',
      detail
        ? `Αποτυχία αυθεντικοποίησης Viva: ${detail}`
        : `Αποτυχία αυθεντικοποίησης Viva (HTTP ${res.status})`,
      res.status,
    );
  }

  const expiresIn = Number(data.expires_in) || 3600;
  const token = data.access_token;
  tokenCache.set(cacheKey, {
    token,
    expiresAt: Date.now() + Math.max(30, expiresIn - 60) * 1000,
  });
  return token;
}

async function vivaApiRequest<T>(
  path: string,
  init: { method?: string; body?: unknown } = {},
  config: VivaConfig = getGlobalVivaConfig(),
): Promise<T> {
  const environment = config.environment;
  const token = await getVivaAccessToken(config);

  const res = await fetchWithTimeout(`${HOSTS[environment].api}${path}`, {
    method: init.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });

  const text = await res.text().catch(() => '');
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const detail = pickVivaErrorMessage(data) || text.slice(0, 200);
    const code =
      res.status === 401 || res.status === 403
        ? 'VIVA_AUTH_ERROR'
        : res.status === 404
          ? 'VIVA_NOT_FOUND'
          : 'VIVA_API_ERROR';
    throw new VivaPaymentError(
      code,
      detail ? `Viva: ${detail}` : `Σφάλμα Viva (HTTP ${res.status})`,
      res.status,
    );
  }

  return data as T;
}

export interface FinanceVivaOrderInput {
  entryId: string;
  partyName: string;
  description?: string;
  /** Ποσό σε EUR (όχι cents) */
  amount: number;
  /** Origin του frontend για success/fail URLs (π.χ. https://app.example.com) */
  origin: string;
  customerEmail?: string;
  customerName?: string;
}

export interface FinanceVivaOrderResult {
  orderCode: string;
  url: string;
  amount: number;
}

/** Δημιουργία payment order στη Viva Smart Checkout για εξόφληση κίνησης ταμείου */
export async function createFinancePaymentOrder(
  input: FinanceVivaOrderInput,
  config: VivaConfig = getGlobalVivaConfig(),
): Promise<FinanceVivaOrderResult> {
  if (!isVivaConfigComplete(config)) {
    throw new VivaPaymentError(
      'VIVA_NOT_CONFIGURED',
      'Δεν είναι ρυθμισμένα Viva credentials (client id / client secret)',
    );
  }
  if (!Number.isFinite(input.amount) || input.amount < VIVA_MIN_AMOUNT) {
    throw new VivaPaymentError(
      'AMOUNT_TOO_SMALL',
      `Το ελάχιστο ποσό πληρωμής με κάρτα είναι ${VIVA_MIN_AMOUNT.toFixed(2)} €`,
    );
  }

  const environment = config.environment;
  const amountCents = Math.round(input.amount * 100);

  const customerTrns =
    `Εξόφληση — ${input.partyName}`.trim().slice(0, 100) || 'Εξόφληση ταμείου';

  const customer: Record<string, string> = { requestLang: 'el-GR' };
  if (input.customerEmail) customer.email = input.customerEmail;
  if (input.customerName) customer.fullName = input.customerName;

  const payload: Record<string, unknown> = {
    amount: amountCents,
    customerTrns,
    customer,
    paymentTimeout: PAYMENT_TIMEOUT_SECONDS,
    // Το merchantTrns ταυτοποιεί την κίνηση ταμείου (επιστρέφεται από το Viva)
    merchantTrns: input.entryId,
  };
  if (config.sourceCode) payload.sourceCode = config.sourceCode;

  const data = await vivaApiRequest<{ orderCode?: string | number; redirectTo?: string }>(
    '/checkout/v2/orders',
    { method: 'POST', body: payload },
    config,
  );

  const orderCode =
    data?.orderCode !== undefined && data?.orderCode !== null
      ? String(data.orderCode)
      : '';
  if (!orderCode) {
    throw new VivaPaymentError(
      'VIVA_ORDER_ERROR',
      'Το Viva δεν επέστρεψε κωδικό πληρωμής.',
    );
  }

  const url =
    typeof data?.redirectTo === 'string' && data.redirectTo
      ? data.redirectTo
      : `${HOSTS[environment].web}/web/checkout?ref=${encodeURIComponent(orderCode)}`;

  return { orderCode, url, amount: input.amount };
}

export interface VivaTransaction {
  transactionId: string;
  orderCode: string;
  /** "F" = ολοκληρωμένη πληρωμή */
  statusId: string;
  /** Ποσό σε EUR */
  amount: number;
  amountCents: number;
  currencyCode?: string;
  /** Το reference που δώσαμε εμείς στο order (entryId) */
  merchantTrns?: string;
  customerTrns?: string;
  transactionTypeId?: number;
  bankId?: string;
  /** Ημερομηνία/ώρα συναλλαγής (ISO) */
  insDate?: string;
  /** Καλυμμένος αριθμός κάρτας (π.χ. 523929XXXXXX0101) */
  cardNumber?: string;
  cardTypeId?: number;
  email?: string;
  fullName?: string;
  authorizationId?: string;
  sourceCode?: string;
}

/** Status "F" = Finished (πληρωμή ολοκληρώθηκε) */
export function isVivaTransactionPaid(transaction: VivaTransaction): boolean {
  return transaction.statusId.toUpperCase() === 'F';
}

async function retrieveVivaTransactionWithConfig(
  transactionId: string,
  config: VivaConfig,
): Promise<VivaTransaction> {
  const id = String(transactionId || '').trim();
  if (!id) {
    throw new VivaPaymentError('VALIDATION_ERROR', 'Λείπει το transactionId');
  }

  const data = await vivaApiRequest<any>(
    `/checkout/v2/transactions/${encodeURIComponent(id)}`,
    {},
    config,
  );
  if (!data || typeof data !== 'object') {
    throw new VivaPaymentError(
      'VIVA_TRANSACTION_ERROR',
      'Το Viva δεν επέστρεψε στοιχεία συναλλαγής.',
    );
  }

  const rawOrderCode = data.orderCode ?? data.OrderCode;
  const statusId = String(data.statusId ?? data.StatusId ?? '').trim();
  const rawAmount = data.amount ?? data.Amount;
  const amount = Number(
    typeof rawAmount === 'number' ? rawAmount : String(rawAmount ?? '').replace(',', '.'),
  );

  if (!Number.isFinite(amount) || amount < 0) {
    throw new VivaPaymentError(
      'VIVA_TRANSACTION_ERROR',
      'Το Viva επέστρεψε μη έγκυρο ποσό συναλλαγής.',
    );
  }

  const currencyCode = data.currencyCode ?? data.CurrencyCode;
  const merchantTrns = data.merchantTrns ?? data.MerchantTrns;
  const customerTrns = data.customerTrns ?? data.CustomerTrns;
  const bankId = data.bankId ?? data.BankId;
  const optStr = (value: any): string | undefined =>
    value !== undefined && value !== null && value !== '' ? String(value) : undefined;

  return {
    transactionId: String(data.transactionId ?? data.TransactionId ?? id),
    orderCode:
      rawOrderCode !== undefined && rawOrderCode !== null ? String(rawOrderCode) : '',
    statusId,
    amount: Math.round(amount * 100) / 100,
    amountCents: Math.round(amount * 100),
    currencyCode: optStr(currencyCode),
    merchantTrns: optStr(merchantTrns),
    customerTrns: optStr(customerTrns),
    transactionTypeId:
      typeof data.transactionTypeId === 'number' ? data.transactionTypeId : undefined,
    bankId: typeof bankId === 'string' && bankId ? bankId : undefined,
    insDate: optStr(data.insDate ?? data.InsDate),
    cardNumber: optStr(data.cardNumber ?? data.CardNumber),
    cardTypeId: typeof data.cardTypeId === 'number' ? data.cardTypeId : undefined,
    email: optStr(data.email ?? data.Email),
    fullName: optStr(data.fullName ?? data.FullName),
    authorizationId: optStr(data.authorizationId ?? data.AuthorizationId),
    sourceCode: optStr(data.sourceCode ?? data.SourceCode),
  };
}

/**
 * Ανάκτηση συναλλαγής από το Viva (πηγή αλήθειας, ποτέ μόνο το redirect/webhook).
 * Αν δεν δοθεί config, δοκιμάζει όλα τα ρυθμισμένα Viva configs (global + κέντρα).
 */
export async function retrieveVivaTransaction(
  transactionId: string,
  config?: VivaConfig,
): Promise<VivaTransaction> {
  if (config) return retrieveVivaTransactionWithConfig(transactionId, config);

  const configs = await getAllVivaConfigs();
  if (configs.length === 0) {
    throw new VivaPaymentError(
      'VIVA_NOT_CONFIGURED',
      'Δεν είναι ρυθμισμένα κλειδιά Viva (env ή κέντρα αναφοράς)',
    );
  }

  let lastError: unknown;
  for (const cfg of configs) {
    try {
      return await retrieveVivaTransactionWithConfig(transactionId, cfg);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof VivaPaymentError) throw lastError;
  throw new VivaPaymentError(
    'VIVA_TRANSACTION_ERROR',
    (lastError as any)?.message || 'Η συναλλαγή Viva δεν βρέθηκε',
  );
}

let webhookKeyCache: { key: string; cacheKey: string } | null = null;

async function getVivaWebhookKeyForConfig(config: VivaConfig): Promise<string> {
  const environment = config.environment;
  const cacheKey = `${environment}|${config.clientId}|${config.merchantId}`;
  if (webhookKeyCache && webhookKeyCache.cacheKey === cacheKey) {
    return webhookKeyCache.key;
  }

  // Νέο endpoint (Bearer OAuth2)
  try {
    const data = await vivaApiRequest<any>('/acquiring/v1/webhooks/token', {}, config);
    const key = data?.key ?? data?.Key;
    if (typeof key === 'string' && key) {
      webhookKeyCache = { key, cacheKey };
      return key;
    }
  } catch {
    // fallback στο παλιό endpoint
  }

  // Παλιό endpoint (Basic Merchant ID : API Key)
  if (!config.merchantId || !config.apiKey) {
    throw new VivaPaymentError(
      'VIVA_WEBHOOK_NOT_CONFIGURED',
      'Λείπουν Merchant ID / API Key για το Viva webhook key',
    );
  }

  const basic = Buffer.from(
    `${config.merchantId}:${config.apiKey}`,
    'utf8',
  ).toString('base64');

  const res = await fetchWithTimeout(
    `${HOSTS[environment].web}/api/messages/config/token`,
    {
      method: 'GET',
      headers: { Authorization: `Basic ${basic}`, Accept: 'application/json' },
    },
    15000,
  );

  const text = await res.text().catch(() => '');
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  const key = data?.Key ?? data?.key;
  if (!res.ok || typeof key !== 'string' || !key) {
    throw new VivaPaymentError(
      'VIVA_WEBHOOK_KEY_ERROR',
      `Αποτυχία λήψης webhook key από το Viva (HTTP ${res.status})`,
      res.status,
    );
  }

  webhookKeyCache = { key, cacheKey };
  return key;
}

/**
 * Το κλειδί που πρέπει να επιστρέψει το webhook endpoint ({"Key": "..."})
 * όταν το Viva κάνει verify το URL μας.
 */
export async function getVivaWebhookKey(config?: VivaConfig): Promise<string> {
  const configs = config ? [config] : await getAllVivaConfigs();
  if (configs.length === 0) {
    throw new VivaPaymentError(
      'VIVA_WEBHOOK_NOT_CONFIGURED',
      'Δεν είναι ρυθμισμένα κλειδιά Viva για το webhook key',
    );
  }

  let lastError: unknown;
  for (const cfg of configs) {
    try {
      return await getVivaWebhookKeyForConfig(cfg);
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError instanceof VivaPaymentError) throw lastError;
  throw new VivaPaymentError(
    'VIVA_WEBHOOK_KEY_ERROR',
    (lastError as any)?.message || 'Αποτυχία λήψης webhook key από το Viva',
  );
}

export interface VivaWebhookEvent {
  eventTypeId: number | null;
  transactionId: string;
  orderCode?: string;
  statusId?: string;
}

/** Εξαγωγή πεδίων από το payload του Viva webhook (υποστηρίζει PascalCase/camelCase) */
export function parseVivaWebhookEvent(body: any): VivaWebhookEvent {
  const root = body || {};
  const data = root.EventData ?? root.eventData ?? root;
  const typeRaw = root.EventTypeId ?? root.eventTypeId;
  const eventTypeId =
    typeRaw !== undefined && typeRaw !== null && Number.isFinite(Number(typeRaw))
      ? Number(typeRaw)
      : null;

  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = data?.[key] ?? root?.[key];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  };

  const transactionId = String(pick('TransactionId', 'transactionId') ?? '').trim();
  const orderCode = pick('OrderCode', 'orderCode');
  const statusId = pick('StatusId', 'statusId');

  return {
    eventTypeId,
    transactionId,
    orderCode: orderCode !== undefined ? String(orderCode) : undefined,
    statusId: statusId !== undefined ? String(statusId) : undefined,
  };
}

/** Μετάφραση σφάλματος Viva σε { code, message } για απάντηση HTTP */
export function describeVivaError(error: unknown): { code: string; message: string } {
  if (error instanceof VivaPaymentError) {
    return { code: error.code, message: error.message };
  }
  return {
    code: 'VIVA_ERROR',
    message: (error as any)?.message || 'Σφάλμα επικοινωνίας με το Viva',
  };
}
