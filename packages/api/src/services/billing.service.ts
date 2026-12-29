// ============================================================
// Τιμολόγηση μονάδων υγείας
// - Κατάλογος χρεώσιμων υπηρεσιών (admin → Οικονομικά)
// - Τρόπος χρέωσης ανά μονάδα: συνδρομή | ποσοστό (admin → Μονάδες υγείας)
// - Μηνιαία τιμολόγηση την 1η κάθε μήνα για τον προηγούμενο μήνα
// ============================================================

import { dbService, financeStatusFromAmounts, type FinanceEntry } from '../db/db.service';

export type BillingMode = 'none' | 'subscription' | 'percentage';

export interface BillingService {
  id: string;
  code: string;
  name: string;
  description?: string;
  price: number;
  active: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface HealthUnitBilling {
  unitId: string;
  unitCode?: string;
  unitName?: string;
  billingMode: BillingMode;
  contractStartDate?: string;
  /** Ποσοστό ως δεκαδικό (0.03 = 3%) */
  percentageRate: number;
  serviceIds: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface BillingInvoiceLine {
  serviceId?: string;
  code?: string;
  description: string;
  quantity: number;
  unitPrice: number;
  amount: number;
}

export interface BillingInvoice {
  id: string;
  invoiceNumber: string;
  unitId: string;
  unitCode?: string;
  unitName: string;
  period: string;
  periodStart: string;
  periodEnd: string;
  issueDate: string;
  dueDate?: string;
  billingMode: BillingMode;
  lines: BillingInvoiceLine[];
  details: Record<string, any>;
  subtotal: number;
  amount: number;
  currency: string;
  financeEntryId?: string;
  status: 'pending' | 'partial' | 'settled' | 'cancelled';
  paidAmount: number;
  createdAt: string;
}

export interface HealthUnitInfo {
  id: string;
  code: string;
  name: string;
  vatNumber?: string | null;
  active: boolean;
  memberIds: string[];
}

const round2 = (value: number) => Math.round((Number(value) || 0) * 100) / 100;
const round4 = (value: number) => Math.round((Number(value) || 0) * 10000) / 10000;

/** Postgres DATE → YYYY-MM-DD χωρίς timezone shifts */
function toDateOnly(value: any): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') return value.slice(0, 10);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function athensDateString(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Athens',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function astraSchema(): string {
  const raw = (process.env.ASTRA_SCHEMA || 'astra').trim();
  return /^[a-z_][a-z0-9_]*$/i.test(raw) ? raw : 'astra';
}

export function isValidPeriod(period: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(period);
}

export function periodBounds(period: string): { start: string; end: string; days: number } {
  if (!isValidPeriod(period)) throw new Error('Μη έγκυρη περίοδος (YYYY-MM)');
  const [year, month] = period.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    start: `${period}-01`,
    end: `${period}-${String(lastDay).padStart(2, '0')}`,
    days: lastDay,
  };
}

export function nextPeriodStart(period: string): string {
  if (!isValidPeriod(period)) throw new Error('Μη έγκυρη περίοδος (YYYY-MM)');
  const [year, month] = period.split('-').map(Number);
  const next = new Date(Date.UTC(year, month, 1));
  return next.toISOString().slice(0, 10);
}

export function previousPeriod(now: Date = new Date()): string {
  const today = athensDateString(now);
  const [year, month] = today.slice(0, 7).split('-').map(Number);
  const prev = new Date(Date.UTC(year, month - 2, 1));
  return prev.toISOString().slice(0, 7);
}

function daysBetweenInclusive(from: string, to: string): number {
  const fromMs = new Date(`${from}T00:00:00Z`).getTime();
  const toMs = new Date(`${to}T00:00:00Z`).getTime();
  return Math.floor((toMs - fromMs) / 86400000) + 1;
}

function maxDate(a: string, b: string): string {
  return a >= b ? a : b;
}

function normalizeRate(value: unknown): number {
  const raw = Number(String(value ?? '').replace(',', '.'));
  if (!Number.isFinite(raw) || raw < 0) return 0.03;
  // Δέχεται είτε 0.03 είτε 3 (ποσοστό %) και αποθηκεύει πάντα δεκαδικό.
  return raw > 1 ? round4(raw / 100) : round4(raw);
}

function mapServiceRow(row: any): BillingService {
  return {
    id: String(row.id),
    code: String(row.code),
    name: String(row.name),
    description: row.description || undefined,
    price: round2(Number(row.price || 0)),
    active: Boolean(row.active),
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
  };
}

function mapUnitBillingRow(row: any): HealthUnitBilling {
  return {
    unitId: String(row.unit_id),
    unitCode: row.unit_code || undefined,
    unitName: row.unit_name || undefined,
    billingMode: (['none', 'subscription', 'percentage'].includes(row.billing_mode)
      ? row.billing_mode
      : 'none') as BillingMode,
    contractStartDate: toDateOnly(row.contract_start_date),
    percentageRate: Number(row.percentage_rate) || 0.03,
    serviceIds: Array.isArray(row.service_ids) ? row.service_ids.map(String) : [],
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : undefined,
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : undefined,
  };
}

function mapInvoiceRow(row: any): BillingInvoice {
  const paidAmount = round2(Number(row.paid_amount || 0));
  const statusRaw = String(row.finance_status || 'pending');
  const status = (['pending', 'partial', 'settled', 'cancelled'].includes(statusRaw)
    ? statusRaw
    : 'pending') as BillingInvoice['status'];
  return {
    id: String(row.id),
    invoiceNumber: String(row.invoice_number),
    unitId: String(row.unit_id),
    unitCode: row.unit_code || undefined,
    unitName: String(row.unit_name),
    period: String(row.period),
    periodStart: toDateOnly(row.period_start) || String(row.period_start),
    periodEnd: toDateOnly(row.period_end) || String(row.period_end),
    issueDate: toDateOnly(row.issue_date) || String(row.issue_date),
    dueDate: toDateOnly(row.due_date),
    billingMode: (row.billing_mode === 'percentage' ? 'percentage' : 'subscription') as BillingMode,
    lines: Array.isArray(row.lines) ? row.lines : [],
    details: row.details && typeof row.details === 'object' ? row.details : {},
    subtotal: round2(Number(row.subtotal || 0)),
    amount: round2(Number(row.amount || 0)),
    currency: String(row.currency || 'EUR'),
    financeEntryId: row.finance_entry_id || undefined,
    status,
    paidAmount,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}

function getPool() {
  const pool = dbService.getPool();
  if (!pool) throw new Error('Database not initialized');
  return pool;
}

// ── Χρεώσιμες υπηρεσίες ─────────────────────────────────────

export async function listBillingServices(): Promise<BillingService[]> {
  const pool = getPool();
  const res = await pool.query(
    `SELECT id, code, name, description, price, active, created_at, updated_at
     FROM billing_services ORDER BY active DESC, name ASC`
  );
  return res.rows.map(mapServiceRow);
}

export async function createBillingService(input: {
  code: string;
  name: string;
  description?: string;
  price: number;
  active?: boolean;
}): Promise<BillingService> {
  const code = String(input.code || '').trim().toUpperCase();
  const name = String(input.name || '').trim();
  const price = round2(Number(input.price));
  if (!code || !name) throw new Error('Απαιτούνται κωδικός και όνομα υπηρεσίας');
  if (!Number.isFinite(price) || price < 0) throw new Error('Μη έγκυρη τιμή υπηρεσίας');

  const pool = getPool();
  const id = `billing_service_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const res = await pool.query(
    `INSERT INTO billing_services (id, code, name, description, price, active)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING id, code, name, description, price, active, created_at, updated_at`,
    [id, code, name, String(input.description || '').trim() || null, price, input.active !== false]
  );
  return mapServiceRow(res.rows[0]);
}

export async function updateBillingService(
  id: string,
  input: Partial<{ code: string; name: string; description?: string; price: number; active: boolean }>
): Promise<BillingService | null> {
  const pool = getPool();
  const existing = await pool.query('SELECT * FROM billing_services WHERE id = $1', [id]);
  if (existing.rows.length === 0) return null;
  const current = mapServiceRow(existing.rows[0]);

  const code = input.code !== undefined ? String(input.code).trim().toUpperCase() : current.code;
  const name = input.name !== undefined ? String(input.name).trim() : current.name;
  const price = input.price !== undefined ? round2(Number(input.price)) : current.price;
  const active = input.active !== undefined ? Boolean(input.active) : current.active;
  const description =
    input.description !== undefined
      ? String(input.description || '').trim() || null
      : current.description || null;

  if (!code || !name) throw new Error('Απαιτούνται κωδικός και όνομα υπηρεσίας');
  if (!Number.isFinite(price) || price < 0) throw new Error('Μη έγκυρη τιμή υπηρεσίας');

  const res = await pool.query(
    `UPDATE billing_services
     SET code = $2, name = $3, description = $4, price = $5, active = $6, updated_at = NOW()
     WHERE id = $1
     RETURNING id, code, name, description, price, active, created_at, updated_at`,
    [id, code, name, description, price, active]
  );
  return mapServiceRow(res.rows[0]);
}

export async function deleteBillingService(id: string): Promise<boolean> {
  const pool = getPool();
  const res = await pool.query('DELETE FROM billing_services WHERE id = $1 RETURNING id', [id]);
  return res.rows.length > 0;
}

// ── Μονάδες υγείας (astra schema) ───────────────────────────

export async function listHealthUnits(): Promise<HealthUnitInfo[]> {
  const pool = getPool();
  const schema = astraSchema();
  try {
    const units = await pool.query(
      `SELECT id::text, code, name, vat_number, active FROM ${schema}.health_units ORDER BY active DESC, name ASC`
    );
    const members = await pool.query(
      `SELECT unit_id::text AS unit_id, user_id::text AS user_id FROM ${schema}.unit_users`
    );
    const byUnit = new Map<string, string[]>();
    for (const row of members.rows) {
      const list = byUnit.get(row.unit_id) || [];
      list.push(row.user_id);
      byUnit.set(row.unit_id, list);
    }
    return units.rows.map((row: any) => ({
      id: String(row.id),
      code: String(row.code),
      name: String(row.name),
      vatNumber: row.vat_number || null,
      active: Boolean(row.active),
      memberIds: byUnit.get(String(row.id)) || [],
    }));
  } catch (error: any) {
    console.warn('Astra health units lookup failed:', error?.message || error);
    return [];
  }
}

export async function getHealthUnitInfo(unitId: string): Promise<HealthUnitInfo | null> {
  const units = await listHealthUnits();
  return units.find(unit => unit.id === unitId) || null;
}

export async function getUserHealthUnitIds(userIds: string[]): Promise<string[]> {
  const ids = userIds.filter(Boolean);
  if (ids.length === 0) return [];
  const pool = getPool();
  const schema = astraSchema();
  try {
    const res = await pool.query(
      `SELECT DISTINCT u.id::text AS unit_id
       FROM ${schema}.health_units u
       LEFT JOIN ${schema}.unit_users uu ON uu.unit_id = u.id
       WHERE u.active = true
         AND (uu.user_id::text = ANY($1::text[]) OR u.user_id::text = ANY($1::text[]))`,
      [ids]
    );
    return res.rows.map(row => String(row.unit_id));
  } catch (error: any) {
    console.warn('Astra user units lookup failed:', error?.message || error);
    return [];
  }
}

// ── Τρόπος χρέωσης ανά μονάδα ───────────────────────────────

export async function getUnitBilling(unitId: string): Promise<HealthUnitBilling> {
  const pool = getPool();
  const res = await pool.query('SELECT * FROM health_unit_billing WHERE unit_id = $1', [unitId]);
  if (res.rows.length > 0) return mapUnitBillingRow(res.rows[0]);
  const unit = await getHealthUnitInfo(unitId);
  return {
    unitId,
    unitCode: unit?.code,
    unitName: unit?.name,
    billingMode: 'none',
    contractStartDate: undefined,
    percentageRate: 0.03,
    serviceIds: [],
  };
}

export async function listUnitBillings(): Promise<HealthUnitBilling[]> {
  const pool = getPool();
  const res = await pool.query('SELECT * FROM health_unit_billing ORDER BY unit_name ASC');
  return res.rows.map(mapUnitBillingRow);
}

export async function saveUnitBilling(
  unitId: string,
  input: {
    billingMode: BillingMode;
    contractStartDate?: string | null;
    percentageRate?: number;
    serviceIds?: string[];
  }
): Promise<HealthUnitBilling> {
  const mode = input.billingMode;
  if (!['none', 'subscription', 'percentage'].includes(mode)) {
    throw new Error('Μη έγκυρος τρόπος χρέωσης');
  }
  const unit = await getHealthUnitInfo(unitId);
  if (!unit) throw new Error('Η μονάδα υγείας δεν βρέθηκε');

  const contractStartDate = input.contractStartDate
    ? String(input.contractStartDate).trim()
    : null;
  if (contractStartDate && !/^\d{4}-\d{2}-\d{2}$/.test(contractStartDate)) {
    throw new Error('Μη έγκυρη ημερομηνία έναρξης σύμβασης (YYYY-MM-DD)');
  }

  const rate = input.percentageRate !== undefined ? normalizeRate(input.percentageRate) : 0.03;
  if (rate <= 0 || rate > 1) throw new Error('Μη έγκυρο ποσοστό χρέωσης (0–100%)');

  const services = await listBillingServices();
  const validServiceIds = new Set(services.map(service => service.id));
  const serviceIds = Array.from(
    new Set((input.serviceIds || []).map(String).filter(id => validServiceIds.has(id)))
  );

  const pool = getPool();
  const res = await pool.query(
    `INSERT INTO health_unit_billing
       (unit_id, unit_code, unit_name, billing_mode, contract_start_date, percentage_rate, service_ids, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,NOW())
     ON CONFLICT (unit_id) DO UPDATE SET
       unit_code = EXCLUDED.unit_code,
       unit_name = EXCLUDED.unit_name,
       billing_mode = EXCLUDED.billing_mode,
       contract_start_date = EXCLUDED.contract_start_date,
       percentage_rate = EXCLUDED.percentage_rate,
       service_ids = EXCLUDED.service_ids,
       updated_at = NOW()
     RETURNING *`,
    [
      unitId,
      unit.code,
      unit.name,
      mode,
      contractStartDate,
      rate,
      JSON.stringify(serviceIds),
    ]
  );
  return mapUnitBillingRow(res.rows[0]);
}

// ── Τιμολόγια ───────────────────────────────────────────────

export interface BillingDebtBreakdownItem {
  entryId: string;
  issueDate?: string;
  centerId?: string;
  centerName: string;
  documentId?: string;
  documentType?: string;
  tradeCode?: string;
  series?: string;
  description?: string;
  amount: number;
}

async function getPercentageDebtBreakdown(
  fromDate: string,
  toDate: string,
  memberIds: string[]
): Promise<BillingDebtBreakdownItem[]> {
  const pool = getPool();
  const res = await pool.query(
    `SELECT id, issue_date, party_id, party_name, amount, data
     FROM finance_entries
     WHERE direction = 'debt'
       AND party_type = 'reference_center'
       AND status <> 'cancelled'
       AND issue_date >= $1::date
       AND issue_date <= $2::date
       AND COALESCE(data->'source'->>'system', '') <> 'platform_billing'
       AND (
         doctor_id IS NULL
         OR (${memberIds.length > 0 ? 'doctor_id = ANY($3::text[])' : 'false'})
       )
     ORDER BY issue_date ASC, id ASC`,
    memberIds.length > 0 ? [fromDate, toDate, memberIds] : [fromDate, toDate]
  );
  return res.rows.map((row: any) => {
    const data = row.data || {};
    const source = data.source || {};
    return {
      entryId: String(row.id),
      issueDate: toDateOnly(row.issue_date),
      centerId: row.party_id ? String(row.party_id) : undefined,
      centerName: String(row.party_name || data.partyName || '—'),
      documentId: source.documentId ? String(source.documentId) : undefined,
      documentType: source.documentType ? String(source.documentType) : undefined,
      tradeCode: source.tradeCode ? String(source.tradeCode) : undefined,
      series: source.series ? String(source.series) : undefined,
      description: data.description ? String(data.description) : undefined,
      amount: round2(Number(row.amount || 0)),
    };
  });
}

export async function listBillingInvoices(filters: {
  unitId?: string;
  period?: string;
} = {}): Promise<BillingInvoice[]> {
  const pool = getPool();
  const conditions: string[] = [];
  const values: any[] = [];
  if (filters.unitId) {
    values.push(filters.unitId);
    conditions.push(`i.unit_id = $${values.length}`);
  }
  if (filters.period) {
    values.push(filters.period);
    conditions.push(`i.period = $${values.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await pool.query(
    `SELECT i.*,
            f.data->>'status' AS finance_status,
            COALESCE((f.data->>'paidAmount')::numeric, 0)::float8 AS paid_amount
     FROM billing_invoices i
     LEFT JOIN finance_entries f ON f.id = i.finance_entry_id
     ${where}
     ORDER BY i.period DESC, i.created_at DESC`,
    values
  );
  return res.rows.map(mapInvoiceRow);
}

/** Ένα τιμολόγιο με πλήρη ανάλυση (backfill ανάλυσης οφειλών για παλαιότερα τιμολόγια ποσοστού). */
export async function getBillingInvoiceById(id: string): Promise<BillingInvoice | null> {
  const pool = getPool();
  const res = await pool.query(
    `SELECT i.*,
            f.data->>'status' AS finance_status,
            COALESCE((f.data->>'paidAmount')::numeric, 0)::float8 AS paid_amount
     FROM billing_invoices i
     LEFT JOIN finance_entries f ON f.id = i.finance_entry_id
     WHERE i.id = $1`,
    [id]
  );
  if (res.rows.length === 0) return null;
  const invoice = mapInvoiceRow(res.rows[0]);

  if (invoice.billingMode === 'percentage' && !Array.isArray(invoice.details?.debts)) {
    const bounds = periodBounds(invoice.period);
    const fromDate = String(invoice.details?.periodFrom || invoice.periodStart || bounds.start);
    const toDate = String(invoice.details?.periodTo || invoice.periodEnd || bounds.end);
    const units = await listHealthUnits();
    const unit = units.find(item => item.id === invoice.unitId);
    const debts = await getPercentageDebtBreakdown(fromDate, toDate, unit?.memberIds || []);
    const baseAmount = round2(debts.reduce((sum, item) => sum + item.amount, 0));
    const rate =
      Number(invoice.details?.rate) > 0
        ? Number(invoice.details.rate)
        : round4(invoice.amount / (baseAmount || 1));
    invoice.details = {
      ...invoice.details,
      baseType: 'reference_center_debts',
      periodFrom: fromDate,
      periodTo: toDate,
      baseAmount,
      entryCount: debts.length,
      rate,
      ratePercent: round4(rate * 100),
      debts,
    };
    await pool.query('UPDATE billing_invoices SET details = $2::jsonb WHERE id = $1', [
      id,
      JSON.stringify(invoice.details),
    ]);
  }

  return invoice;
}

async function nextInvoiceNumber(period: string): Promise<string> {
  const pool = getPool();
  const compact = period.replace('-', '');
  const res = await pool.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(invoice_number FROM '([0-9]+)$') AS INTEGER)), 0) AS max_seq
     FROM billing_invoices WHERE period = $1`,
    [period]
  );
  const seq = Number(res.rows[0]?.max_seq || 0) + 1;
  return `INV-${compact}-${String(seq).padStart(4, '0')}`;
}

export interface GenerateInvoicesResult {
  period: string;
  created: BillingInvoice[];
  skipped: Array<{ unitId: string; unitName?: string; reason: string }>;
}

export async function generateMonthlyInvoices(options: {
  period?: string;
  unitId?: string;
  now?: Date;
} = {}): Promise<GenerateInvoicesResult> {
  const period = options.period || previousPeriod(options.now);
  if (!isValidPeriod(period)) throw new Error('Μη έγκυρη περίοδος (YYYY-MM)');
  const bounds = periodBounds(period);
  const issueDate = nextPeriodStart(period);
  const pool = getPool();

  const configs = await listUnitBillings();
  const services = await listBillingServices();
  const serviceById = new Map(services.map(service => [service.id, service]));
  const units = await listHealthUnits();
  const unitById = new Map(units.map(unit => [unit.id, unit]));

  const created: BillingInvoice[] = [];
  const skipped: GenerateInvoicesResult['skipped'] = [];

  for (const config of configs) {
    if (options.unitId && config.unitId !== options.unitId) continue;
    if (config.billingMode === 'none') {
      if (options.unitId) skipped.push({ unitId: config.unitId, unitName: config.unitName, reason: 'no_billing_mode' });
      continue;
    }

    const existing = await pool.query(
      'SELECT id FROM billing_invoices WHERE unit_id = $1 AND period = $2',
      [config.unitId, period]
    );
    if (existing.rows.length > 0) {
      skipped.push({ unitId: config.unitId, unitName: config.unitName, reason: 'exists' });
      continue;
    }

    const unit = unitById.get(config.unitId);
    const unitName = unit?.name || config.unitName || config.unitId;
    const unitCode = unit?.code || config.unitCode;

    if (!config.contractStartDate) {
      skipped.push({ unitId: config.unitId, unitName, reason: 'no_contract_start' });
      continue;
    }
    if (config.contractStartDate > bounds.end) {
      skipped.push({ unitId: config.unitId, unitName, reason: 'before_contract' });
      continue;
    }

    const effectiveStart = maxDate(bounds.start, config.contractStartDate);
    const billableDays = daysBetweenInclusive(effectiveStart, bounds.end);
    const prorated = billableDays < bounds.days;
    const ratio = prorated ? billableDays / bounds.days : 1;

    const lines: BillingInvoiceLine[] = [];
    const details: Record<string, any> = {};

    if (config.billingMode === 'subscription') {
      const activeServices = config.serviceIds
        .map(id => serviceById.get(id))
        .filter((service): service is BillingService => Boolean(service && service.active));
      if (activeServices.length === 0) {
        skipped.push({ unitId: config.unitId, unitName, reason: 'no_active_services' });
        continue;
      }
      for (const service of activeServices) {
        const amount = round2(service.price * ratio);
        if (amount <= 0) continue;
        lines.push({
          serviceId: service.id,
          code: service.code,
          description: service.name,
          quantity: round4(ratio),
          unitPrice: service.price,
          amount,
        });
      }
      details.billableDays = prorated ? billableDays : bounds.days;
      details.totalDays = bounds.days;
      details.prorated = prorated;
      details.serviceCount = activeServices.length;
    } else {
      const memberIds = unit?.memberIds || [];
      const debts = await getPercentageDebtBreakdown(effectiveStart, bounds.end, memberIds);
      const baseAmount = round2(debts.reduce((sum, item) => sum + item.amount, 0));
      const entryCount = debts.length;
      const rate = config.percentageRate > 0 ? config.percentageRate : 0.03;
      const amount = round2(baseAmount * rate);
      if (baseAmount <= 0 || amount <= 0) {
        skipped.push({ unitId: config.unitId, unitName, reason: 'no_center_debts' });
        continue;
      }
      const ratePercent = round4(rate * 100);
      lines.push({
        description: `Ποσοστό ${ratePercent}% επί οφειλών σε κέντρα αναφοράς`,
        quantity: 1,
        unitPrice: amount,
        amount,
      });
      details.baseType = 'reference_center_debts';
      details.baseAmount = baseAmount;
      details.entryCount = entryCount;
      details.rate = rate;
      details.ratePercent = ratePercent;
      details.periodFrom = effectiveStart;
      details.periodTo = bounds.end;
      details.debts = debts;
    }

    const amount = round2(lines.reduce((sum, line) => sum + line.amount, 0));
    if (amount <= 0) {
      skipped.push({ unitId: config.unitId, unitName, reason: 'zero_amount' });
      continue;
    }

    const invoiceId = `billing_inv_${config.unitId}_${period}`;
    const financeEntryId = `finance_invoice_${config.unitId}_${period}`;
    const nowIso = new Date().toISOString();
    const financeEntry: FinanceEntry = {
      id: financeEntryId,
      direction: 'debt',
      partyType: 'health_unit',
      partyId: config.unitId,
      partyName: unitName,
      healthUnitId: config.unitId,
      description: `Τιμολόγιο πλατφόρμας — περίοδος ${period}`,
      amount,
      paidAmount: 0,
      status: financeStatusFromAmounts({ amount, paidAmount: 0 }),
      issueDate,
      notes: lines.map(line => line.description).join(' · '),
      payments: [],
      source: {
        system: 'platform_billing',
        documentId: invoiceId,
        documentType: 'invoice',
        netAmount: amount,
        vatAmount: 0,
        totalAmount: amount,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    let invoiceNumber = await nextInvoiceNumber(period);
    let invoiceRow: any = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const inserted = await pool.query(
          `INSERT INTO billing_invoices
             (id, invoice_number, unit_id, unit_code, unit_name, period, period_start, period_end,
              issue_date, due_date, billing_mode, lines, details, subtotal, amount, currency, finance_entry_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,'EUR',$16)
           RETURNING *`,
          [
            invoiceId,
            invoiceNumber,
            config.unitId,
            unitCode || null,
            unitName,
            period,
            bounds.start,
            bounds.end,
            issueDate,
            null,
            config.billingMode,
            JSON.stringify(lines),
            JSON.stringify(details),
            amount,
            amount,
            financeEntryId,
          ]
        );
        invoiceRow = inserted.rows[0];
        break;
      } catch (error: any) {
        if (error?.code === '23505' && attempt < 4) {
          invoiceNumber = await nextInvoiceNumber(period);
          continue;
        }
        throw error;
      }
    }
    if (!invoiceRow) throw new Error('Αδυναμία δημιουργίας αριθμού τιμολογίου');

    try {
      await dbService.saveFinanceEntry(financeEntry);
    } catch (error) {
      await pool.query('DELETE FROM billing_invoices WHERE id = $1', [invoiceId]).catch(() => undefined);
      throw error;
    }

    created.push(mapInvoiceRow({ ...invoiceRow, finance_status: 'pending', paid_amount: 0 }));
  }

  return { period, created, skipped };
}

/**
 * Μηνιαία εκτέλεση: τιμολογεί τον προηγούμενο μήνα.
 * Idempotent — μπορεί να τρέχει σε κάθε startup/ημέρα και συμπληρώνει ό,τι λείπει.
 */
export async function runScheduledBilling(now: Date = new Date()): Promise<GenerateInvoicesResult> {
  const period = previousPeriod(now);
  return generateMonthlyInvoices({ period, now });
}
