// ============================================================
// Integrations health & usage checks (admin only)
//
// Ελέγχει διαπιστευτήρια και διαθεσιμότητα για τις εξωτερικές
// ενοποιήσεις της εφαρμογής και επιστρέφει —όπου ο πάροχος το
// εκθέτει— υπόλοιπα χρήσης (credits, balance, όρια).
//
// Κανόνες:
//  • Ποτέ δεν επιστρέφονται μυστικά· μόνο masked ενδείξεις.
//  • Κάθε έλεγχος έχει δικό του timeout και δεν ρίχνει το endpoint.
//  • Σύντομο cache ώστε το UI refresh να μην πλημμυρίζει τα APIs.
// ============================================================

import {
  LAB_REPO_BASE_URL,
  describeLabRepoCredentials,
  labRepoApiKey,
  labRepoApiKeySource,
  labRepoAuthHeaders,
  resolveLabRepoCredentials,
} from './lab-repo-config';
import {
  CONNECTION_TTL_MS,
  isEfulfillmentConfigured,
  testApiKey as testEfulfillmentApiKey,
} from './efulfillment.service';
import { dbService } from '../db/db.service';
import * as net from 'net';
import { resolveDocumentsConfig } from './documents-sync.service';
import { getHapioConfig, getProject, listLocations, listResources, listServices } from './hapio.service';
import {
  BOOT_VIVA_API_KEY,
  BOOT_VIVA_CLIENT_ID,
  BOOT_VIVA_CLIENT_SECRET,
  BOOT_VIVA_MERCHANT_ID,
  BOOT_VIVA_SOURCE_CODE,
} from '../env';
import {
  getAllVivaConfigs,
  getGlobalVivaConfig,
  getVivaAccessToken,
  getVivaEnvironment,
  isVivaConfigComplete,
  VIVA_MIN_AMOUNT,
} from './viva.service';

export type IntegrationStatus = 'ok' | 'degraded' | 'error' | 'not_configured';

export interface IntegrationConfigItem {
  label: string;
  value: string;
}

export interface IntegrationUsageItem {
  label: string;
  value: string;
  hint?: string;
}

export interface IntegrationCheck {
  id: string;
  name: string;
  group: string;
  description: string;
  status: IntegrationStatus;
  message?: string;
  latencyMs: number | null;
  checkedAt: string;
  config: IntegrationConfigItem[];
  usage: IntegrationUsageItem[];
  docsUrl?: string;
}

const PROBE_TIMEOUT_MS = 8_000;
const CACHE_TTL_MS = 20_000;

let cache: { at: number; userId: string; results: IntegrationCheck[] } | null = null;
let inflight: Promise<IntegrationCheck[]> | null = null;

// ── Helpers ──

function mask(value: string | null | undefined): string {
  const raw = (value || '').trim();
  if (!raw) return '(κενό)';
  if (raw.length <= 8) return '••••';
  return `${raw.slice(0, 4)}…${raw.slice(-4)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

interface ProbeResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  data?: any;
  text?: string;
  headers?: Headers;
  error?: string;
}

async function probe(
  url: string,
  init: RequestInit = {},
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();

  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const latencyMs = Date.now() - started;
    const text = await res.text().catch(() => '');
    let data: any;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    return {
      ok: res.ok,
      status: res.status,
      latencyMs,
      data,
      text: text.slice(0, 500),
      headers: res.headers,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error:
        err?.name === 'AbortError'
          ? `Δεν υπήρξε απάντηση εντός ${Math.round(timeoutMs / 1000)}s`
          : err?.cause?.code || err?.message || String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ο φορέας (ΗΔΥΚΑ) απαντά 401/403 στο gateway όταν απαιτείται αυθεντικοποίηση.
 * Αυτό σημαίνει ότι η υπηρεσία είναι ενεργή, οπότε ΔΕΝ θεωρείται σφάλμα.
 */
function isAuthGate(status: number): boolean {
  return status === 401 || status === 403;
}

/** Το μήνυμα του φορέα αναφέρεται σε απόρριψη αυθεντικοποίησης (401/403); */
function isAuthGateMessage(message?: string | null): boolean {
  return Boolean(message && /\b40[13]\b/.test(message));
}

function describeHttpFailure(result: ProbeResult): string {
  if (result.error) return result.error;

  let detail = '';
  if (result.data && typeof result.data === 'object') {
    detail =
      result.data.description ||
      result.data.detail ||
      result.data.message ||
      result.data.error ||
      '';
  }
  if (!detail && result.text) {
    detail = result.text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  }
  return `HTTP ${result.status}${detail ? ` — ${detail}` : ''}`;
}

function baseResult(
  id: string,
  name: string,
  group: string,
  description: string,
  docsUrl?: string
): IntegrationCheck {
  return {
    id,
    name,
    group,
    description,
    status: 'not_configured',
    latencyMs: null,
    checkedAt: nowIso(),
    config: [],
    usage: [],
    docsUrl,
  };
}

const NO_USAGE: IntegrationUsageItem[] = [
  { label: 'Υπόλοιπο χρήσης', value: 'Δεν παρέχεται από τον πάροχο' },
];

// ── ΗΔΥΚΑ — Αποτελέσματα (Lab Data Repository) ──

async function checkHidikaResults(userId: string): Promise<IntegrationCheck> {
  const result = baseResult(
    'hidika-results',
    'ΗΔΥΚΑ — Αποτελέσματα',
    'ΗΔΥΚΑ',
    'Lab Data Repository: αποστολή εργαστηριακών αποτελεσμάτων και master data.',
    'https://testeps.e-prescription.gr/labdatarepository'
  );

  const apiKey = labRepoApiKey();
  const keySource = labRepoApiKeySource();
  const credentials = await resolveLabRepoCredentials(userId).catch(() => null);
  const described = await describeLabRepoCredentials(userId).catch(() => null);

  result.config = [
    { label: 'Endpoint', value: LAB_REPO_BASE_URL },
    {
      label: 'Api-Key',
      value: apiKey ? `${mask(apiKey)} (${keySource === 'database' ? 'βάση' : 'env'})` : '(κενό)',
    },
    { label: 'Χρήστης φορέα', value: described?.username || '(δεν έχει οριστεί)' },
    { label: 'Διαπιστευτήρια', value: credentials ? 'Ναι' : 'Όχι' },
  ];
  result.usage = NO_USAGE;

  if (!apiKey) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί Api-Key (LAB_REPO_API_KEY / EFULFILLMENT_API_KEY).';
    return result;
  }

  if (!credentials) {
    const reach = await probe(LAB_REPO_BASE_URL, { method: 'GET' });
    result.latencyMs = reach.latencyMs;

    if (isAuthGate(reach.status)) {
      result.status = 'ok';
      result.message = `Ο φορέας απάντησε HTTP ${reach.status} (αναμενόμενο) — η υπηρεσία είναι ενεργή. Δεν έχουν οριστεί διαπιστευτήρια φορέα για αυτόν τον χρήστη.`;
    } else if (reach.status > 0) {
      result.status = 'degraded';
      result.message = `Το endpoint απαντά (HTTP ${reach.status}), αλλά λείπουν τα διαπιστευτήρια φορέα (username/password). Συνδεθείτε από την εφαρμογή χρηστών.`;
    } else {
      result.status = 'error';
      result.message = `Το endpoint δεν είναι προσβάσιμο: ${reach.error}`;
    }
    return result;
  }

  let headers: Record<string, string> = {};
  try {
    headers = labRepoAuthHeaders(credentials);
  } catch (err: any) {
    result.status = 'degraded';
    result.message = err?.message || 'Δεν ήταν δυνατή η προετοιμασία των headers.';
    return result;
  }

  const url = `${LAB_REPO_BASE_URL}/api/masterdata/exam-codes/loinc?page=1&pageSize=1&onlyWithLoincs=false`;
  const res = await probe(url, { headers });

  result.latencyMs = res.latencyMs;

  if (res.ok) {
    result.status = 'ok';
    result.message = 'Επιτυχής αυθεντικοποίηση στον φορέα.';
  } else if (res.status === 401 || res.status === 403) {
    result.status = 'ok';
    result.message = `Ο φορέας απάντησε HTTP ${res.status} (αναμενόμενο) — η υπηρεσία είναι ενεργή.`;
  } else {
    result.status = 'error';
    result.message = describeHttpFailure(res);
  }

  return result;
}

// ── ΗΔΥΚΑ — Παραπεμπτικά (e-Fulfillment) ──

async function checkHidikaReferrals(userId: string): Promise<IntegrationCheck> {
  const result = baseResult(
    'hidika-referrals',
    'ΗΔΥΚΑ — Παραπεμπτικά',
    'ΗΔΥΚΑ',
    'e-Fulfillment: άντληση και εκτέλεση παραπεμπτικών.',
    'https://testeps.e-prescription.gr/efulfillment'
  );

  const baseUrl = (
    process.env.EFULFILLMENT_BASE_URL || 'https://testeps.e-prescription.gr/efulfillment'
  ).replace(/\/+$/, '');

  const state = await dbService.getEfulfillmentState(userId).catch(() => null);
  const credentials = await dbService.getEfulfillmentCredentials(userId).catch(() => null);

  const profile = state?.profile as any;
  result.config = [
    { label: 'Endpoint', value: baseUrl },
    {
      label: 'Api-Key',
      value: isEfulfillmentConfigured() ? mask(process.env.EFULFILLMENT_API_KEY) : '(κενό)',
    },
    { label: 'Χρήστης φορέα', value: state?.username || credentials?.username || '(δεν έχει οριστεί)' },
    { label: 'Φορέας', value: profile?.organizationName || profile?.name || '—' },
  ];

  const lastSync = state?.lastSyncAt ? new Date(state.lastSyncAt) : null;
  result.usage = [
    {
      label: 'Τελευταία ανανέωση σύνδεσης',
      value: lastSync ? lastSync.toLocaleString('el-GR') : '—',
    },
    {
      label: 'Ισχύς σύνδεσης έως',
      value: lastSync
        ? new Date(lastSync.getTime() + CONNECTION_TTL_MS).toLocaleString('el-GR')
        : '—',
      hint: 'Ο φορέας επιτρέπει σύνδεση 24 ώρες',
    },
    { label: 'Υπόλοιπο χρήσης', value: 'Δεν παρέχεται από τον πάροχο' },
  ];

  if (!isEfulfillmentConfigured()) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί EFULFILLMENT_API_KEY.';
    return result;
  }

  if (!credentials) {
    const reach = await probe(baseUrl, { method: 'GET' });
    result.latencyMs = reach.latencyMs;

    if (isAuthGate(reach.status)) {
      result.status = 'ok';
      result.message = `Ο φορέας απάντησε HTTP ${reach.status} (αναμενόμενο) — η υπηρεσία είναι ενεργή. Δεν έχουν αποθηκευτεί στοιχεία σύνδεσης (username/password) για αυτόν τον χρήστη.`;
    } else if (reach.status > 0) {
      result.status = 'degraded';
      result.message = `Το endpoint απαντά (HTTP ${reach.status}), αλλά δεν έχουν αποθηκευτεί στοιχεία σύνδεσης (username/password) του φορέα.`;
    } else {
      result.status = 'error';
      result.message = `Το endpoint δεν είναι προσβάσιμο: ${reach.error}`;
    }
    return result;
  }

  const started = Date.now();
  const test = await testEfulfillmentApiKey(credentials);
  result.latencyMs = Date.now() - started;

  if (test.ok) {
    result.status = 'ok';
    result.message = 'Api-Key και σύνδεση φορέα έγκυρα.';
    if (state?.lastError && !isAuthGateMessage(state.lastError)) {
      result.status = 'degraded';
      result.message = `Η τελευταία επικοινωνία είχε σφάλμα: ${state.lastError}`;
    }
  } else if (test.code === 'AUTH') {
    // 401/403 από τον φορέα: η υπηρεσία απαντά και η αυθεντικοποίηση φτάνει σε αυτήν.
    result.status = 'ok';
    result.message = 'Ο φορέας απάντησε 401/403 (αναμενόμενο) — η υπηρεσία είναι ενεργή.';
  } else if (test.inconclusive) {
    result.status = 'degraded';
    result.message = test.error || 'Δεν ήταν δυνατός ο έλεγχος.';
  } else {
    result.status = 'error';
    result.message = test.error || 'Αποτυχία επικοινωνίας με τον φορέα.';
  }

  return result;
}

// ── Microanalysi — Invoice (Emporiko Documents API: μόνο health check) ──
//
// Ο έλεγχος χτυπά το /health της υπηρεσίας με Basic auth (username/password)
// και επιβεβαιώνει ότι λειτουργεί. Δεν χρησιμοποιείται ο κωδικός κέντρου
// (documentsCode) ούτε καλείται το /api/documents.

async function checkMicroanalysiInvoice(): Promise<IntegrationCheck> {
  const result = baseResult(
    'microanalysi-invoice',
    'Microanalysi — Invoice',
    'Microanalysi',
    'Emporiko Documents API: έλεγχος λειτουργίας της υπηρεσίας παραστατικών.',
    'http://microanalysi.fortiddns.com:8000/docs'
  );

  const center = await dbService.getReferenceCenter('microanalysis').catch(() => null);
  if (!center) {
    result.status = 'degraded';
    result.message = 'Δεν βρέθηκε το κέντρο «microanalysis» στη βάση.';
    return result;
  }

  const cfg = resolveDocumentsConfig(center);
  const healthPath = (process.env.EMPORIKO_DOCUMENTS_HEALTH_PATH || '/health').trim();
  const hasCredentials = Boolean(cfg.username && cfg.password);

  result.config = [
    { label: 'Endpoint', value: cfg.url || '(κενό)' },
    { label: 'Health path', value: healthPath },
    { label: 'Χρήστης', value: cfg.username || '(κενό)' },
    { label: 'Κωδικός πρόσβασης', value: cfg.password ? '•••• (ορίστηκε)' : '(κενό)' },
  ];
  result.usage = NO_USAGE;

  if (!cfg.url) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί το URL του Documents API (EMPORIKO_DOCUMENTS_URL).';
    return result;
  }

  const target = `${cfg.url}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}`;
  const headers: Record<string, string> = { Accept: 'application/json' };

  if (hasCredentials) {
    headers.Authorization = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
  }

  const res = await probe(target, { headers });
  result.latencyMs = res.latencyMs;

  if (res.ok) {
    const serviceStatus = typeof res.data?.status === 'string' ? res.data.status : null;
    const application = typeof res.data?.application === 'string' ? res.data.application : null;

    result.status = 'ok';
    result.message = 'Η υπηρεσία λειτουργεί.';
    result.usage = [
      { label: 'Κατάσταση υπηρεσίας', value: serviceStatus || 'OK' },
      ...(application ? [{ label: 'Εφαρμογή', value: application }] : []),
    ];
    return result;
  }

  if (res.status === 401 || res.status === 403) {
    if (hasCredentials) {
      result.status = 'error';
      result.message = `Η υπηρεσία απέρριψε τα διαπιστευτήρια (HTTP ${res.status}).`;
    } else {
      // Χωρίς credentials το 401 σημαίνει ότι η υπηρεσία είναι ζωντανή.
      result.status = 'degraded';
      result.message = `Η υπηρεσία απαντά (HTTP ${res.status}) αλλά απαιτεί αυθεντικοποίηση.`;
    }
    return result;
  }

  result.status = 'error';
  result.message = `${describeHttpFailure(res)} — ελέγξτε δικτυακή πρόσβαση ή ότι η υπηρεσία είναι ενεργή.`;

  return result;
}

// ── Microanalysi — Εντολές / Αποτελέσματα (ping endpoints) ──
//
// Τα endpoints του Microanalysi είναι listeners που απαντούν χωρίς auth:
//   • /RESULTS     → επιστρέφει XML <Results>…</Results>
//   • /SLISMESSAGE → κλείνει τη σύνδεση χωρίς σώμα (ping-only)
// Γι' αυτό ο έλεγχος θεωρείται επιτυχής με HTTP απάντηση ή, αν το HTTP
// δεν επιστρέφει τίποτα, με επιτυχή σύνδεση TCP στη θύρα.

function tcpProbe(host: string, port: number, timeoutMs = PROBE_TIMEOUT_MS): Promise<{
  ok: boolean;
  latencyMs: number;
  error?: string;
}> {
  return new Promise(resolve => {
    const started = Date.now();
    const socket = net.connect({ host, port });

    const finish = (ok: boolean, error?: string) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ ok, latencyMs: Date.now() - started, error });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, `TCP timeout (${Math.round(timeoutMs / 1000)}s)`));
    socket.once('error', err => finish(false, (err as NodeJS.ErrnoException).code || err.message));
  });
}

/** Εξαγωγή πρώτου XML tag value (χωρίς εξάρτηση από parser) */
function xmlValue(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? match[1].trim() : null;
}

function microanalysiUsage(xml: string | undefined): IntegrationUsageItem[] {
  if (!xml || !/<Results>/i.test(xml)) return NO_USAGE;

  const usage: IntegrationUsageItem[] = [];
  const orderId = xmlValue(xml, 'OrderID');
  const date = xmlValue(xml, 'OrderDate');
  const time = xmlValue(xml, 'OrderTime');
  const status = xmlValue(xml, 'Status');
  const remarks = xmlValue(xml, 'Remarks');

  usage.push({
    label: 'Τελευταίο μήνυμα',
    value: date ? `${date}${time ? ` ${time}` : ''}` : '—',
    hint: orderId ? `OrderID: ${orderId}` : undefined,
  });

  if (status !== null) {
    usage.push({
      label: 'Status μηνύματος',
      value: status,
      hint: remarks || undefined,
    });
  }

  return usage;
}

async function checkMicroanalysiEndpoint(
  kind: 'orders' | 'results',
  name: string,
  description: string
): Promise<IntegrationCheck> {
  const envPrefix = kind === 'orders' ? 'MICROANALYSI_ORDERS' : 'MICROANALYSI_RESULTS';
  const result = baseResult(`microanalysi-${kind}`, name, 'Microanalysi', description);

  const url = (process.env[`${envPrefix}_URL`] || '').trim().replace(/\/+$/, '');
  const healthPathEnv = process.env[`${envPrefix}_HEALTH_PATH`];
  // null = έλεγχος του URL ως έχει (ping mode, χωρίς auth)
  const healthPath = healthPathEnv === undefined ? null : healthPathEnv.trim();
  const apiKey = (process.env[`${envPrefix}_API_KEY`] || '').trim();

  result.config = [
    { label: 'Endpoint', value: url || '(δεν έχει οριστεί)' },
    { label: 'Έλεγχος', value: healthPath ? `HTTP ${healthPath}` : 'Ping (χωρίς auth)' },
    { label: 'Api-Key', value: apiKey ? mask(apiKey) : '(δεν απαιτείται)' },
  ];
  result.usage = NO_USAGE;

  if (!url) {
    result.status = 'not_configured';
    result.message = `Ορίστε ${envPrefix}_URL για ενεργό έλεγχο.`;
    return result;
  }

  const headers: Record<string, string> = { Accept: 'application/xml, text/xml, application/json, */*' };
  if (apiKey) headers['x-api-key'] = apiKey;

  const target = healthPath ? `${url}${healthPath.startsWith('/') ? healthPath : `/${healthPath}`}` : url;
  const res = await probe(target, { headers });

  result.latencyMs = res.latencyMs;

  if (res.ok) {
    result.status = 'ok';
    result.message = 'Το endpoint απάντησε επιτυχώς.';
    result.usage = microanalysiUsage(res.text);
    return result;
  }

  if (res.status === 401 || res.status === 403) {
    result.status = 'error';
    result.message = `Απόρριψη αυθεντικοποίησης (HTTP ${res.status}).`;
    return result;
  }

  if (res.status > 0) {
    result.status = 'error';
    result.message = describeHttpFailure(res);
    return result;
  }

  // Καμία HTTP απάντηση (π.χ. ο listener κλείνει τη σύνδεση) → TCP έλεγχος.
  try {
    const parsed = new URL(url);
    const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
    const tcp = await tcpProbe(parsed.hostname, port);

    if (tcp.ok) {
      result.status = 'ok';
      result.message =
        'Η θύρα είναι προσβάσιμη (TCP). Το endpoint δεν επιστρέφει σώμα HTTP — αναμενόμενο για ping-only listener.';
    } else {
      result.status = 'error';
      result.message = `Μη προσβάσιμο: ${tcp.error || 'TCP connection failed'}`;
    }
  } catch (err: any) {
    result.status = 'error';
    result.message = err?.message || 'Μη έγκυρο endpoint URL.';
  }

  return result;
}

// ── Google News (GNews) ──

async function checkGoogleNews(): Promise<IntegrationCheck> {
  const result = baseResult(
    'google-news',
    'Google News',
    'Υπηρεσίες',
    'GNews API: ιατρικά νέα στο dashboard των χρηστών.',
    'https://gnews.io/docs/v4'
  );

  const apiKey = (process.env.GNEWS_API_KEY || '').trim();
  result.config = [
    { label: 'Endpoint', value: 'https://gnews.io/api/v4' },
    { label: 'Api-Key', value: apiKey ? mask(apiKey) : '(κενό)' },
  ];

  if (!apiKey) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί GNEWS_API_KEY στο περιβάλλον του API.';
    result.usage = NO_USAGE;
    return result;
  }

  const params = new URLSearchParams({
    category: 'health',
    lang: 'el',
    max: '1',
    apikey: apiKey,
  });
  const res = await probe(`https://gnews.io/api/v4/top-headlines?${params.toString()}`, {
    headers: { Accept: 'application/json' },
  });

  result.latencyMs = res.latencyMs;

  const limit = res.headers?.get('x-ratelimit-limit');
  const remaining = res.headers?.get('x-ratelimit-remaining');
  const reset = res.headers?.get('x-ratelimit-reset');

  if (res.ok) {
    result.status = 'ok';
    result.message = 'Το Api-Key είναι ενεργό.';
    result.usage = remaining
      ? [
          { label: 'Αιτήματα που απομένουν', value: remaining, hint: limit ? `Όριο: ${limit}` : undefined },
          ...(reset ? [{ label: 'Επαναφορά ορίου', value: reset }] : []),
        ]
      : [
          {
            label: 'Υπόλοιπο χρήσης',
            value: 'Δεν παρέχεται από τον πάροχο',
            hint: 'Το GNews δεν εκθέτει όρια κατανάλωσης μέσω API',
          },
        ];
  } else if (res.status === 401 || res.status === 403) {
    result.status = 'error';
    result.message = `Μη έγκυρο Api-Key (HTTP ${res.status}).`;
    result.usage = NO_USAGE;
  } else if (res.status === 429) {
    result.status = 'error';
    result.message = 'Έχει εξαντληθεί το ημερήσιο όριο αιτημάτων του GNews.';
    result.usage = NO_USAGE;
  } else {
    result.status = 'error';
    result.message = describeHttpFailure(res);
    result.usage = NO_USAGE;
  }

  return result;
}

// ── Hapio ──

async function checkHapio(): Promise<IntegrationCheck> {
  const result = baseResult(
    'hapio',
    'Hapio',
    'Υπηρεσίες',
    'Hapio Booking API: online ραντεβού και συγχρονισμός bookings.',
    'https://docs.hapio.io'
  );

  const config = await getHapioConfig().catch(() => null);

  result.config = [
    { label: 'Endpoint', value: config?.baseUrl || '—' },
    { label: 'Api-Key', value: config?.apiKey ? mask(config.apiKey) : '(κενό)' },
    { label: 'Location', value: config?.locationId || '—' },
    { label: 'Service', value: config?.serviceId || '—' },
    { label: 'Resource', value: config?.resourceId || '—' },
  ];

  if (!config?.apiKey) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί HAPIO_API_KEY (env ή Ρυθμίσεις).';
    result.usage = NO_USAGE;
    return result;
  }

  const started = Date.now();
  try {
    const [project, locations, services, resources] = await Promise.all([
      getProject(),
      listLocations(),
      listServices(),
      listResources(),
    ]);

    result.latencyMs = Date.now() - started;
    result.status = 'ok';
    result.message = 'Επιτυχής σύνδεση στο Hapio.';
    result.usage = [
      { label: 'Project', value: `${project.name}${project.enabled ? '' : ' (ανενεργό)'}` },
      { label: 'Τοποθεσίες', value: String(locations.length) },
      { label: 'Υπηρεσίες', value: String(services.length) },
      { label: 'Πόροι / προσωπικό', value: String(resources.length) },
    ];
  } catch (err: any) {
    result.latencyMs = Date.now() - started;
    result.status = 'error';
    result.message = err?.message || 'Αποτυχία επικοινωνίας με το Hapio.';
    result.usage = NO_USAGE;
  }

  return result;
}

// ── Brevo ──

async function checkBrevo(): Promise<IntegrationCheck> {
  const result = baseResult(
    'brevo',
    'Brevo',
    'Υπηρεσίες',
    'Email & SMS υπενθυμίσεων ραντεβού.',
    'https://developers.brevo.com/reference/get-account'
  );

  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  const sender = (process.env.SENDER_EMAIL || '').trim();

  result.config = [
    { label: 'Endpoint', value: 'https://api.brevo.com/v3' },
    { label: 'Api-Key', value: apiKey ? mask(apiKey) : '(κενό)' },
    { label: 'Sender email', value: sender || '(κενό)' },
    {
      label: 'SMS',
      value: (process.env.SMS_ENABLED || 'true').toLowerCase() === 'false' ? 'Ανενεργό' : 'Ενεργό',
    },
  ];

  if (!apiKey) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί BREVO_API_KEY στο περιβάλλον του API.';
    result.usage = NO_USAGE;
    return result;
  }

  const res = await probe('https://api.brevo.com/v3/account', {
    headers: { 'api-key': apiKey, Accept: 'application/json' },
  });

  result.latencyMs = res.latencyMs;

  if (res.ok) {
    const plan = Array.isArray(res.data?.plan) ? (res.data.plan as any[]) : [];
    const usage: IntegrationUsageItem[] = plan.map(item => {
      const planType = String(item?.type || '').toLowerCase();
      const creditsType = String(item?.creditsType || '');

      // Το Brevo δίνει creditsType "sendLimit" τόσο για email όσο και για SMS —
      // ο διαχωρισμός γίνεται από το πεδίο `type` (free/classic/… vs sms).
      const isSms = planType === 'sms' || creditsType.toLowerCase() === 'sms';
      const label = isSms
        ? 'SMS credits'
        : creditsType && creditsType !== 'sendLimit'
          ? creditsType
          : 'Email credits';

      return {
        label,
        value: item?.credits !== undefined && item?.credits !== null ? String(item.credits) : '—',
        hint: item?.type ? `Πλάνο: ${item.type}` : undefined,
      };
    });

    result.status = 'ok';
    result.message = `Συνδεδεμένος λογαριασμός${res.data?.companyName ? `: ${res.data.companyName}` : ''}.`;
    result.usage =
      usage.length > 0
        ? usage
        : [
            {
              label: 'Υπόλοιπο χρήσης',
              value: 'Δεν επιστράφηκε πλάνο',
              hint: 'Το API δεν έδωσε πληροφορία credits',
            },
          ];
  } else if (res.status === 401 || res.status === 403) {
    result.status = 'error';
    result.message = `Μη έγκυρο Api-Key (HTTP ${res.status}).`;
    result.usage = NO_USAGE;
  } else {
    result.status = 'error';
    result.message = describeHttpFailure(res);
    result.usage = NO_USAGE;
  }

  return result;
}

// ── Viva Payments ──

async function checkViva(): Promise<IntegrationCheck> {
  const environment = getVivaEnvironment();
  const result = baseResult(
    'viva',
    'Viva Payments',
    'Υπηρεσίες',
    'Πληρωμές ταμείου με κάρτα (Viva Smart Checkout) και webhooks.',
    'https://www.vivapayments.com'
  );

  const configs = await getAllVivaConfigs();
  const globalConfig = getGlobalVivaConfig();
  const globalConfigured = isVivaConfigComplete(globalConfig);
  const centerConfigs = Math.max(0, configs.length - (globalConfigured ? 1 : 0));

  result.config = [
    { label: 'Περιβάλλον (env)', value: environment === 'live' ? 'live' : 'demo' },
    { label: 'Client ID', value: BOOT_VIVA_CLIENT_ID ? mask(BOOT_VIVA_CLIENT_ID) : '(κενό)' },
    { label: 'Client secret', value: BOOT_VIVA_CLIENT_SECRET ? '•••• (ορίστηκε)' : '(κενό)' },
    { label: 'Merchant ID', value: BOOT_VIVA_MERCHANT_ID ? mask(BOOT_VIVA_MERCHANT_ID) : '(κενό)' },
    { label: 'API key', value: BOOT_VIVA_API_KEY ? mask(BOOT_VIVA_API_KEY) : '(κενό)' },
    { label: 'Source code', value: BOOT_VIVA_SOURCE_CODE || '(default)' },
    { label: 'Κέντρα με δικά τους κλειδιά', value: String(centerConfigs) },
    { label: 'Webhook', value: configs.length > 0 ? 'έτοιμο' : '(κενό)' },
    { label: 'Ελάχιστο ποσό', value: `${VIVA_MIN_AMOUNT.toFixed(2)} €` },
  ];

  if (configs.length === 0) {
    result.status = 'not_configured';
    result.message = 'Δεν υπάρχουν κλειδιά Viva ούτε στο env ούτε σε κέντρο αναφοράς.';
    result.usage = NO_USAGE;
    return result;
  }

  const started = Date.now();
  let failed = 0;
  let firstError = '';
  for (const config of configs) {
    try {
      await getVivaAccessToken(config);
    } catch (err: any) {
      failed++;
      if (!firstError) firstError = err?.message || 'Αποτυχία επικοινωνίας με το Viva.';
    }
  }
  result.latencyMs = Date.now() - started;
  if (failed === 0) {
    result.status = 'ok';
    result.message = `Επιτυχής σύνδεση με Viva (${environment === 'live' ? 'live' : 'demo'}) · ${
      configs.length
    } ${configs.length === 1 ? 'λογαριασμός' : 'λογαριασμοί'}.`;
    result.usage = NO_USAGE;
  } else {
    result.status = failed === configs.length ? 'error' : 'degraded';
    result.message = `${failed}/${configs.length} Viva ${
      configs.length === 1 ? 'σύνδεση απέτυχε' : 'συνδέσεις απέτυχαν'
    }: ${firstError}`;
    result.usage = NO_USAGE;
  }

  return result;
}

// ── Εφαρμογές: Vercel (frontend / booking / admin) ──

async function checkVercelProject(
  id: string,
  name: string,
  description: string,
  projectEnvKey: string
): Promise<IntegrationCheck> {
  const result = baseResult(id, name, 'Εφαρμογές', description, 'https://vercel.com/dashboard');

  const token = (process.env.VERCEL_TOKEN || '').trim();
  const project = (process.env[projectEnvKey] || '').trim();
  const teamId = (process.env.VERCEL_TEAM_ID || '').trim();

  const teamQuery = teamId ? `?teamId=${encodeURIComponent(teamId)}` : '';

  result.config = [
    { label: 'Πλατφόρμα', value: 'Vercel' },
    { label: 'Project', value: project || `(ορίστε ${projectEnvKey})` },
    { label: 'Token', value: token ? mask(token) : '(κενό)' },
  ];
  result.usage = NO_USAGE;

  if (!token) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί VERCEL_TOKEN στο περιβάλλον του API.';
    return result;
  }

  if (!project) {
    result.status = 'not_configured';
    result.message = `Δεν έχει οριστεί ${projectEnvKey} (project id ή name στο Vercel).`;
    return result;
  }

  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const started = Date.now();

  const projectRes = await probe(
    `https://api.vercel.com/v9/projects/${encodeURIComponent(project)}${teamQuery}`,
    { headers }
  );
  result.latencyMs = Date.now() - started;

  if (!projectRes.ok) {
    if (projectRes.status === 404) {
      result.status = 'degraded';
      result.message = `Το project «${project}» δεν βρέθηκε στο Vercel — δεν έχει γίνει ακόμη deploy.`;
      return result;
    }

    result.status = 'error';
    result.message =
      projectRes.status === 401 || projectRes.status === 403
        ? `Μη έγκυρο VERCEL_TOKEN (HTTP ${projectRes.status}).`
        : describeHttpFailure(projectRes);
    return result;
  }

  const projectData = projectRes.data || {};
  const teamSuffix = teamId ? `&teamId=${encodeURIComponent(teamId)}` : '';
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;

  const deploymentsRes = await probe(
    `https://api.vercel.com/v6/deployments?projectId=${encodeURIComponent(
      projectData.id || project
    )}&limit=20&since=${since}${teamSuffix}`,
    { headers }
  );

  const deployments: any[] = Array.isArray(deploymentsRes.data?.deployments)
    ? deploymentsRes.data.deployments
    : [];

  const productionTarget = projectData?.targets?.production;
  const productionAlias: string[] = Array.isArray(projectData?.alias)
    ? projectData.alias
    : Array.isArray(productionTarget?.alias)
      ? productionTarget.alias
      : [];

  const latest = deployments[0];
  const readyCount = deployments.filter(d => d?.state === 'READY' || d?.readyState === 'READY').length;
  const errorCount = deployments.filter(
    d => d?.state === 'ERROR' || d?.readyState === 'ERROR'
  ).length;

  const usage: IntegrationUsageItem[] = [];

  if (latest) {
    const created = latest.createdAt ? new Date(latest.createdAt) : null;
    const ageMinutes = created ? Math.round((Date.now() - created.getTime()) / 60000) : null;

    usage.push({
      label: 'Τελευταίο deployment',
      value: latest.state || latest.readyState || '—',
      hint: created
        ? `${created.toLocaleString('el-GR')}${
            ageMinutes !== null && ageMinutes < 1440
              ? ` (${ageMinutes < 60 ? `${ageMinutes}′` : `${Math.round(ageMinutes / 60)}ω`} πριν)`
              : ''
          }`
        : undefined,
    });
  }

  usage.push({
    label: 'Deployments (7 ημέρες)',
    value: String(deployments.length),
    hint: deployments.length > 0 ? `${readyCount} επιτυχή · ${errorCount} σφάλματα` : undefined,
  });

  if (productionAlias.length > 0) {
    usage.push({ label: 'Production URL', value: productionAlias[0] });
  } else {
    const productionDeploy = deployments.find(d => d?.target === 'production' && d?.url);
    if (productionDeploy?.url) {
      usage.push({
        label: 'Production URL',
        value: `https://${productionDeploy.url}`,
        hint: 'Από το τελευταίο production deployment',
      });
    }
  }

  if (projectData.framework) {
    usage.push({ label: 'Framework', value: String(projectData.framework) });
  }

  result.config.push({ label: 'Project ID', value: projectData.id || project });
  result.usage = usage;

  const hasFailure = latest && (latest.state === 'ERROR' || latest.readyState === 'ERROR');

  if (hasFailure) {
    result.status = 'degraded';
    result.message = 'Το τελευταίο deployment απέτυχε — ελέγξτε το Vercel dashboard.';
  } else {
    result.status = 'ok';
    result.message = 'Το project είναι ενεργό και προσβάσιμο.';
  }

  return result;
}

// ── Εφαρμογές: Render (backend) ──

function renderLocalMetrics(): IntegrationUsageItem[] {
  const memory = process.memoryUsage();
  const uptimeSeconds = Math.round(process.uptime());

  return [
    {
      label: 'Uptime διεργασίας',
      value:
        uptimeSeconds < 60
          ? `${uptimeSeconds}″`
          : uptimeSeconds < 3600
            ? `${Math.round(uptimeSeconds / 60)}′`
            : `${(uptimeSeconds / 3600).toFixed(1)}ω`,
    },
    {
      label: 'Μνήμη (RSS)',
      value: `${Math.round(memory.rss / 1024 / 1024)} MB`,
      hint: `Heap: ${Math.round(memory.heapUsed / 1024 / 1024)} / ${Math.round(
        memory.heapTotal / 1024 / 1024
      )} MB`,
    },
    { label: 'Node.js', value: process.version },
  ];
}

async function checkRenderBackend(): Promise<IntegrationCheck> {
  const result = baseResult(
    'render-backend',
    'Render — Backend',
    'Εφαρμογές',
    'REST API του MediLab (Express): deployments, πλάνο και runtime metrics.',
    'https://dashboard.render.com'
  );

  const token = (process.env.RENDER_API_KEY || '').trim();
  const serviceId = (
    process.env.RENDER_BACKEND_SERVICE_ID ||
    process.env.RENDER_SERVICE_ID ||
    ''
  ).trim();

  result.config = [
    { label: 'Πλατφόρμα', value: 'Render' },
    { label: 'Service', value: serviceId || '(ορίστε RENDER_BACKEND_SERVICE_ID)' },
    { label: 'Api-Key', value: token ? mask(token) : '(κενό)' },
    { label: 'Περιβάλλον', value: process.env.RENDER ? 'Render' : 'Τοπικό' },
  ];
  result.usage = renderLocalMetrics();

  if (!token) {
    result.status = 'not_configured';
    result.message = 'Δεν έχει οριστεί RENDER_API_KEY — εμφανίζονται μόνο τοπικά runtime metrics.';
    return result;
  }

  if (!serviceId) {
    result.status = 'degraded';
    result.message = 'Δεν έχει οριστεί RENDER_BACKEND_SERVICE_ID (το βρίσκετε στο Render dashboard → Service ID).';
    return result;
  }

  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  const started = Date.now();

  // Υποστήριξη και ονόματος (π.χ. «medilab-api») εκτός από srv-... id.
  let resolvedServiceId = serviceId;

  if (!serviceId.startsWith('srv-')) {
    const listRes = await probe('https://api.render.com/v1/services?limit=100', { headers });

    if (listRes.ok && Array.isArray(listRes.data)) {
      const match = listRes.data
        .map((item: any) => item?.service ?? item)
        .find((item: any) => item?.name === serviceId);

      if (match?.id) {
        resolvedServiceId = match.id;
        result.config.push({ label: 'Service ID', value: resolvedServiceId });
      }
    }
  }

  const serviceRes = await probe(
    `https://api.render.com/v1/services/${encodeURIComponent(resolvedServiceId)}`,
    { headers }
  );
  result.latencyMs = Date.now() - started;

  if (!serviceRes.ok) {
    if (serviceRes.status === 404) {
      result.status = 'error';
      result.message = `Δεν βρέθηκε service «${serviceId}» στο Render (HTTP 404).`;
      return result;
    }

    result.status = 'error';
    result.message =
      serviceRes.status === 401 || serviceRes.status === 403
        ? `Μη έγκυρο RENDER_API_KEY (HTTP ${serviceRes.status}).`
        : describeHttpFailure(serviceRes);
    return result;
  }

  const service = serviceRes.data || {};
  const details = service.serviceDetails || {};
  const deploysRes = await probe(
    `https://api.render.com/v1/services/${encodeURIComponent(resolvedServiceId)}/deploys?limit=5`,
    { headers }
  );

  const deploys: any[] = Array.isArray(deploysRes.data)
    ? deploysRes.data.map((item: any) => item?.deploy ?? item)
    : [];

  const latest = deploys[0];

  const usage: IntegrationUsageItem[] = [];
  usage.push({ label: 'Service', value: service.name || serviceId });
  usage.push({
    label: 'Κατάσταση',
    value: service.suspended === 'suspended' ? 'Σε αναστολή' : 'Ενεργό',
    hint: details.plan ? `Πλάνο: ${details.plan}` : undefined,
  });

  if (details.region) usage.push({ label: 'Region', value: String(details.region) });
  if (details.numInstances !== undefined) {
    usage.push({ label: 'Instances', value: String(details.numInstances) });
  }

  if (latest) {
    const created = latest.createdAt ? new Date(latest.createdAt) : null;
    usage.push({
      label: 'Τελευταίο deploy',
      value: latest.status || '—',
      hint: created ? created.toLocaleString('el-GR') : undefined,
    });
  }
  usage.push(...renderLocalMetrics());

  result.usage = usage;

  const latestFailed = latest && ['build_failed', 'update_failed', 'canceled', 'deactivated'].includes(String(latest.status));

  if (service.suspended === 'suspended') {
    result.status = 'degraded';
    result.message = 'Η υπηρεσία είναι σε αναστολή (suspended) στο Render.';
  } else if (latestFailed) {
    result.status = 'degraded';
    result.message = `Το τελευταίο deploy ολοκληρώθηκε με κατάσταση «${latest.status}».`;
  } else {
    result.status = 'ok';
    result.message = 'Η υπηρεσία είναι ενεργή.';
  }

  return result;
}

async function checkRenderAstra(): Promise<IntegrationCheck> {
  const result = baseResult(
    'render-astra',
    'Render — ASTRA',
    'Εφαρμογές',
    'ASTRA analyzer gateway (ASTM E1394 / HL7 MLLP) σε Render: deployments και health endpoint.',
    'https://dashboard.render.com'
  );

  const token = (process.env.RENDER_API_KEY || '').trim();
  const serviceId = (
    process.env.RENDER_ASTRA_SERVICE_ID ||
    process.env.ASTRA_RENDER_SERVICE_ID ||
    ''
  ).trim();
  const healthUrl = (
    process.env.ASTRA_HEALTH_URL || 'https://astra-n7lq.onrender.com/health'
  ).trim();

  result.config = [
    { label: 'Πλατφόρμα', value: 'Render' },
    { label: 'Service', value: serviceId || '(ορίστε RENDER_ASTRA_SERVICE_ID)' },
    { label: 'Health URL', value: healthUrl },
    { label: 'Api-Key', value: token ? mask(token) : '(κενό)' },
  ];

  // Το /health του ASTRA εξαιρείται από το x-api-key, οπότε αρκεί για έλεγχο ζωτικότητας.
  // Μεγαλύτερο timeout: στο Render free plan το service κάνει spin-down και το πρώτο
  // αίτημα (cold start) μπορεί να αργήσει αρκετά.
  const healthTimeoutMs = Number(process.env.ASTRA_HEALTH_TIMEOUT_MS) || 25_000;
  const healthStarted = Date.now();
  const healthRes = await probe(healthUrl, { method: 'GET' }, healthTimeoutMs);
  const healthLatency = Date.now() - healthStarted;
  const healthOk = healthRes.ok && healthRes.data?.ok !== false;

  const healthUsage: IntegrationUsageItem[] = [
    {
      label: 'Health endpoint',
      value: healthOk ? 'OK' : healthRes.error ? 'Μη προσβάσιμο' : `HTTP ${healthRes.status}`,
      hint: healthRes.error || undefined,
    },
    { label: 'Απόκριση health', value: `${healthLatency} ms` },
  ];

  result.latencyMs = healthLatency;

  if (!token) {
    result.usage = healthUsage;
    result.status = healthOk ? 'degraded' : 'not_configured';
    result.message = healthOk
      ? `Το gateway απαντά (${healthLatency} ms), αλλά δεν έχει οριστεί RENDER_API_KEY για τον έλεγχο του Render service.`
      : 'Δεν έχει οριστεί RENDER_API_KEY — το health endpoint δεν απαντά.';
    return result;
  }

  if (!serviceId) {
    result.usage = healthUsage;
    result.status = healthOk ? 'degraded' : 'error';
    result.message = healthOk
      ? 'Το gateway απαντά, αλλά δεν έχει οριστεί RENDER_ASTRA_SERVICE_ID (Render dashboard → Service ID).'
      : 'Δεν έχει οριστεί RENDER_ASTRA_SERVICE_ID (Render dashboard → Service ID).';
    return result;
  }

  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };

  // Υποστήριξη και ονόματος (π.χ. «astra») εκτός από srv-... id.
  let resolvedServiceId = serviceId;

  if (!serviceId.startsWith('srv-')) {
    const listRes = await probe('https://api.render.com/v1/services?limit=100', { headers });

    if (listRes.ok && Array.isArray(listRes.data)) {
      const match = listRes.data
        .map((item: any) => item?.service ?? item)
        .find((item: any) => item?.name === serviceId);

      if (match?.id) {
        resolvedServiceId = match.id;
        result.config.push({ label: 'Service ID', value: resolvedServiceId });
      }
    }
  }

  const serviceRes = await probe(
    `https://api.render.com/v1/services/${encodeURIComponent(resolvedServiceId)}`,
    { headers }
  );

  if (!serviceRes.ok) {
    result.usage = healthUsage;
    if (serviceRes.status === 404) {
      result.status = 'error';
      result.message = `Δεν βρέθηκε service «${serviceId}» στο Render (HTTP 404).`;
      return result;
    }

    result.status = 'error';
    result.message =
      serviceRes.status === 401 || serviceRes.status === 403
        ? `Μη έγκυρο RENDER_API_KEY (HTTP ${serviceRes.status}).`
        : describeHttpFailure(serviceRes);
    return result;
  }

  const service = serviceRes.data || {};
  const details = service.serviceDetails || {};
  const deploysRes = await probe(
    `https://api.render.com/v1/services/${encodeURIComponent(resolvedServiceId)}/deploys?limit=5`,
    { headers }
  );

  const deploys: any[] = Array.isArray(deploysRes.data)
    ? deploysRes.data.map((item: any) => item?.deploy ?? item)
    : [];

  const latest = deploys[0];

  const usage: IntegrationUsageItem[] = [
    { label: 'Service', value: service.name || serviceId },
    {
      label: 'Κατάσταση',
      value: service.suspended === 'suspended' ? 'Σε αναστολή' : 'Ενεργό',
      hint: details.plan ? `Πλάνο: ${details.plan}` : undefined,
    },
  ];

  if (details.region) usage.push({ label: 'Region', value: String(details.region) });
  if (details.numInstances !== undefined) {
    usage.push({ label: 'Instances', value: String(details.numInstances) });
  }

  if (latest) {
    const created = latest.createdAt ? new Date(latest.createdAt) : null;
    usage.push({
      label: 'Τελευταίο deploy',
      value: latest.status || '—',
      hint: created ? created.toLocaleString('el-GR') : undefined,
    });
  }

  usage.push(...healthUsage);
  result.usage = usage;

  const latestFailed =
    latest && ['build_failed', 'update_failed', 'canceled', 'deactivated'].includes(String(latest.status));

  if (service.suspended === 'suspended') {
    result.status = 'degraded';
    result.message = 'Η υπηρεσία ASTRA είναι σε αναστολή (suspended) στο Render.';
  } else if (latestFailed) {
    result.status = 'degraded';
    result.message = `Το τελευταίο deploy ολοκληρώθηκε με κατάσταση «${latest.status}».`;
  } else if (!healthOk) {
    result.status = 'degraded';
    result.message =
      healthRes.status === 0
        ? `Το Render service είναι ενεργό, αλλά το health endpoint δεν απάντησε εντός ${Math.round(
            healthTimeoutMs / 1000
          )}s (πιθανό cold start σε free plan).`
        : `Το Render service είναι ενεργό, αλλά το health endpoint απέτυχε: ${describeHttpFailure(
            healthRes
          )}`;
  } else {
    result.status = 'ok';
    result.message = `Η υπηρεσία είναι ενεργή · health OK (${healthLatency} ms).`;
  }

  return result;
}

// ── ngrok (τοπικός agent API + endpoints) ──

interface NgrokTunnel {
  name?: string;
  proto?: string;
  public_url?: string;
  config?: { addr?: string };
  metrics?: { conns?: { count?: number; gauge?: number; rate1?: number } };
}

async function checkNgrok(): Promise<IntegrationCheck> {
  const result = baseResult(
    'ngrok',
    'ngrok',
    'Υπηρεσίες',
    'Τοπικός ngrok agent: health και ενεργά endpoints (tunnels) για δημόσια πρόσβαση σε listeners του ASTRA.',
    'https://dashboard.ngrok.com'
  );

  const agentUrl = (process.env.NGROK_API_URL || 'http://127.0.0.1:4040').trim().replace(/\/+$/, '');
  const authtoken = (process.env.NGROK_AUTHTOKEN || '').trim();
  const apiKey = (process.env.NGROK_API_KEY || '').trim();
  const cloudUrl = (process.env.NGROK_CLOUD_API_URL || 'https://api.ngrok.com')
    .trim()
    .replace(/\/+$/, '');

  result.config = [
    { label: 'Agent API', value: agentUrl },
    { label: 'Authtoken', value: authtoken ? mask(authtoken) : '(κενό)' },
    { label: 'API key (cloud)', value: apiKey ? mask(apiKey) : '(κενό)' },
  ];

  // 1) Τοπικός agent: /api/status (health) + /api/tunnels (endpoints)
  const statusRes = await probe(`${agentUrl}/api/status`, { method: 'GET' }, 4_000);
  const tunnelsRes = await probe(`${agentUrl}/api/tunnels`, { method: 'GET' }, 4_000);

  result.latencyMs = statusRes.latencyMs;

  const agentReachable = statusRes.status > 0 || tunnelsRes.status > 0;
  const agentStatus = statusRes.ok ? String(statusRes.data?.status || '') : '';
  const agentVersion = statusRes.data?.agent_version
    ? String(statusRes.data.agent_version)
    : '';
  const legs: any[] = Array.isArray(statusRes.data?.session?.legs)
    ? statusRes.data.session.legs
    : [];
  const tunnels: NgrokTunnel[] = Array.isArray(tunnelsRes.data?.tunnels)
    ? tunnelsRes.data.tunnels
    : [];

  const usage: IntegrationUsageItem[] = [];

  if (agentReachable) {
    const leg = legs[0];
    const legHint = leg
      ? `${leg.region || '—'}${leg.latency ? ` · ${leg.latency}` : ''}`
      : undefined;

    usage.push({
      label: 'Agent',
      value: agentStatus || 'online',
      hint: `v${agentVersion || '—'}${legHint ? ` · ${legHint}` : ''}`,
    });
    usage.push({ label: 'Endpoints', value: String(tunnels.length) });

    tunnels.forEach((tunnel, index) => {
      const addr = tunnel.config?.addr || '—';
      const conns = tunnel.metrics?.conns?.count;
      usage.push({
        label: `Endpoint ${index + 1}`,
        value: tunnel.public_url || '—',
        hint: `→ ${addr}${conns !== undefined ? ` · ${conns} συνδέσεις` : ''}`,
      });
    });
  }

  // 2) Έλεγχος authtoken (το cloud API απορρίπτει authtoken με ERR_NGROK_206 —
  //    αυτό επιβεβαιώνει ότι το token είναι υπαρκτό· 401/403 σημαίνει άκυρο/ανακληθέν).
  let tokenState: 'valid' | 'invalid' | 'unknown' | 'none' = 'none';

  if (authtoken) {
    const tokenRes = await probe(
      `${cloudUrl}/tunnels?limit=1`,
      {
        headers: { Authorization: `Bearer ${authtoken}`, 'Ngrok-Version': '2' },
      },
      8_000
    );

    if (
      tokenRes.ok ||
      (tokenRes.status === 400 && tokenRes.data?.error_code === 'ERR_NGROK_206')
    ) {
      tokenState = 'valid';
    } else if (tokenRes.status === 401 || tokenRes.status === 403) {
      tokenState = 'invalid';
    } else {
      tokenState = 'unknown';
    }

    usage.push({
      label: 'Authtoken',
      value:
        tokenState === 'valid'
          ? 'Έγκυρο'
          : tokenState === 'invalid'
            ? 'Μη έγκυρο'
            : 'Δεν ελέγχθηκε',
    });
  }

  // 3) Προαιρετικά: cloud endpoints με API key (δουλεύει και εκτός τοπικού μηχανήματος)
  let cloudEndpoints: any[] = [];

  if (apiKey) {
    const endpointsRes = await probe(`${cloudUrl}/endpoints?limit=50`, {
      headers: { Authorization: `Bearer ${apiKey}`, 'Ngrok-Version': '2' },
    });

    if (endpointsRes.ok && Array.isArray(endpointsRes.data?.endpoints)) {
      cloudEndpoints = endpointsRes.data.endpoints;
      usage.push({ label: 'Cloud endpoints', value: String(cloudEndpoints.length) });
    }
  }

  result.usage = usage;

  const agentOnline = agentReachable && agentStatus === 'online';

  if (agentOnline) {
    if (tokenState === 'invalid') {
      result.status = 'degraded';
      result.message = 'Ο ngrok agent είναι online, αλλά το NGROK_AUTHTOKEN απορρίφθηκε (401/403).';
    } else {
      result.status = 'ok';
      result.message =
        `Ο ngrok agent είναι online (v${agentVersion || '—'}) · ` +
        (tunnels.length === 1
          ? '1 ενεργό endpoint.'
          : `${tunnels.length} ενεργά endpoints.`);
    }
  } else if (agentReachable) {
    result.status = 'degraded';
    result.message = `Ο ngrok agent απαντά, αλλά η κατάστασή του είναι «${agentStatus || 'άγνωστη'}».`;
  } else if (cloudEndpoints.length > 0) {
    result.status = 'ok';
    result.message = `Το cloud API του ngrok επιστρέφει ${cloudEndpoints.length} endpoint(s) — ο τοπικός agent δεν είναι προσβάσιμος από το backend.`;
  } else if (tokenState === 'invalid') {
    result.status = 'error';
    result.message = 'Το NGROK_AUTHTOKEN απορρίφθηκε (401/403) και ο τοπικός ngrok agent δεν είναι προσβάσιμος.';
  } else {
    result.status = 'degraded';
    result.message =
      `Δεν βρέθηκε τοπικός ngrok agent στο ${agentUrl} — ` +
      'ο agent τρέχει μόνο στο μηχάνημα όπου ξεκινά (τοπικά).';
  }

  return result;
}

// ── Public API ──

const CHECKS: Array<(userId: string) => Promise<IntegrationCheck>> = [
  () =>
    checkVercelProject(
      'vercel-frontend',
      'Vercel — Frontend',
      'Next.js εφαρμογή χρηστών (medilab-frontend).',
      'VERCEL_FRONTEND_PROJECT'
    ),
  () =>
    checkVercelProject(
      'vercel-booking',
      'Vercel — Booking',
      'Vite εφαρμογή online ραντεβού (booking).',
      'VERCEL_BOOKING_PROJECT'
    ),
  () =>
    checkVercelProject(
      'vercel-admin',
      'Vercel — Admin',
      'Admin console (medilab-admin).',
      'VERCEL_ADMIN_PROJECT'
    ),
  () => checkRenderBackend(),
  () => checkRenderAstra(),
  checkHidikaResults,
  checkHidikaReferrals,
  checkMicroanalysiInvoice,
  userId =>
    checkMicroanalysiEndpoint('orders', 'Microanalysi — Εντολές', 'Διασύνδεση εντολών εξετάσεων με το Microanalysi.'),
  userId =>
    checkMicroanalysiEndpoint('results', 'Microanalysi — Αποτελέσματα', 'Λήψη/αποστολή αποτελεσμάτων με το Microanalysi.'),
  () => checkGoogleNews(),
  () => checkNgrok(),
  () => checkHapio(),
  () => checkBrevo(),
  () => checkViva(),
];

export async function checkIntegrations(options: {
  userId: string;
  refresh?: boolean;
}): Promise<IntegrationCheck[]> {
  const { userId, refresh } = options;

  if (!refresh && cache && cache.userId === userId && Date.now() - cache.at < CACHE_TTL_MS) {
    return cache.results;
  }

  if (inflight) return inflight;

  inflight = (async () => {
    const results = await Promise.all(
      CHECKS.map(async check => {
        try {
          return await check(userId);
        } catch (err: any) {
          const fallback = baseResult(
            `unknown-${Math.random().toString(36).slice(2, 8)}`,
            'Άγνωστη ενοποίηση',
            'Άλλα',
            ''
          );
          fallback.status = 'error';
          fallback.message = err?.message || 'Σφάλμα ελέγχου';
          return fallback;
        }
      })
    );

    cache = { at: Date.now(), userId, results };
    return results;
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}
