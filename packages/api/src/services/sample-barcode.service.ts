// ============================================================
// Barcode δείγματος επίσκεψης (για host query των αναλυτών)
//
// ΠΡΟΣΟΧΗ: Είναι διαφορετικό από το `barcode` αποστολής που ρυθμίζεται
// ανά κέντρο αναφοράς (user_reference_centers.config.barcode).
// Το barcode δείγματος ζει στο visits.data.sampleBarcode.
// ============================================================

const SAMPLE_BARCODE_PREFIX = 'VB';

/** Καθαρίζει/επικυρώνει barcode που δίνει ο χρήστης (A-Z, 0-9, -, _). */
export function normalizeSampleBarcode(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9\-_]/g, '')
    .slice(0, 40);
}

/**
 * Παράγει σταθερής μορφής barcode: `VB-YYYYMMDD-XXXX`
 * (ημερομηνία επίσκεψης + 4 τυχαία base36 chars).
 */
export function generateSampleBarcode(visitDate: string, seed?: string): string {
  const date = new Date(`${visitDate}`.slice(0, 10));
  const stamp = Number.isNaN(date.getTime())
    ? new Date().toISOString().slice(0, 10).replace(/-/g, '')
    : date.toISOString().slice(0, 10).replace(/-/g, '');
  const input = seed ?? `${Date.now()}-${Math.random()}`;
  const suffix = Math.abs(hashString(input)).toString(36).toUpperCase().padStart(4, '0').slice(-4);
  return `${SAMPLE_BARCODE_PREFIX}-${stamp}-${suffix}`;
}

function hashString(value: string): number {
  let hash = 0;
  for (let i = 0; i < value.length; i++) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return hash;
}

/** Σταθερό barcode για υπάρχουσες επισκέψεις (backfill). */
export function sampleBarcodeForVisit(visitId: string, visitDate: string): string {
  return generateSampleBarcode(visitDate, visitId);
}
