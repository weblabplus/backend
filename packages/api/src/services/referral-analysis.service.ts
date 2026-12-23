// ============================================================
// Referral Analysis Service
//
// Μετατρέπει τα αποτελέσματα των εξετάσεων ενός παραπεμπτικού σε
// κανονικοποιημένα LabResult[] και τρέχει:
//   • Rule-based ανάλυση (κρίσιμα flags / παθολογικά ευρήματα)
//   • Trend analysis (διαχρονική σύγκριση με ιστορικό ασθενούς)
//   • Anomaly detection (z-score / IQR / εύρος αναφοράς)
//   • Pattern recognition (ηπατική βλάβη, αναιμία, μεταβολικό σύνδρομο κ.α.)
// ============================================================

import {
  SeverityLevel,
  TestCategory,
  Gender,
  type LabResult,
  type LabTest,
  type ReferenceRange,
  type Patient,
  type Exam,
  type AnalysisResult,
} from '@medilab/core';
import { determineSeverity, isCritical, CRITICAL_SEVERITIES } from '@medilab/core';
import { ruleEngine } from '@medilab/rule-engine';
import { MLEngine, type MLAnalysisResult } from '@medilab/ml-engine';
import { referenceRangeManager } from '@medilab/reference-ranges';
import { dbService } from '../db/db.service';

const mlEngine = new MLEngine();

// ============================================================
// Κανονικοποίηση ονομάτων / κωδικών εξετάσεων
// ============================================================

function normalizeName(value: string): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/ς/g, 'σ')
    .replace(/[^a-z0-9α-ω]+/g, '');
}

const CODE_ALIASES: Record<string, string[]> = {
  WBC: ['wbc', 'wbcs', 'λευκα αιμοσφαιρια', 'λευκα', 'λευκοκυτταρα', 'leukocytes', 'white blood cells'],
  RBC: ['rbc', 'ερυθρα αιμοσφαιρια', 'ερυθρα', 'erythrocytes', 'red blood cells'],
  HGB: ['hgb', 'hb', 'hbg', 'αιμοσφαιρινη', 'hemoglobin', 'haemoglobin'],
  HCT: ['hct', 'αιματοκριτης', 'hematocrit', 'haematocrit'],
  PLT: ['plt', 'plts', 'αιμοπεταλια', 'platelets'],
  MCV: ['mcv', 'mcvμεση', 'mean corpuscular volume'],
  MCH: ['mch', 'mean corpuscular hemoglobin'],
  MCHC: ['mchc'],
  RDW: ['rdw', 'rdwcv'],
  ESR: ['esr', 'tke', 'τκε', 'ταχεια καθιζηση', 'erythrocyte sedimentation rate'],
  GLUCOSE: ['glucose', 'glu', 'σακχαρο', 'σακχαρο νηστειας', 'γλυκοζη', 'γλυκοζη αιματος', 'fbs', 'glucose fasting', 'fasting glucose'],
  HBA1C: ['hba1c', 'a1c', 'γλυκοζυλιωμενη αιμοσφαιρινη', 'αιμοσφαιρινη a1c', 'αιμοσφαιρινηa1c', 'glycated hemoglobin', 'glycosylated hemoglobin'],
  UREA: ['urea', 'bun', 'ουρια', 'ουρια αιματος'],
  CREATININE: ['creatinine', 'crea', 'κρεατινινη', 'κρεατινινη ορου'],
  URIC_ACID: ['uric acid', 'uric', 'ουρικο οξυ', 'ουρικο'],
  TOTAL_CHOLESTEROL: ['total cholesterol', 'cholesterol', 'chol', 'ολικη χοληστερολη', 'ολικη χοληστερινη', 'χοληστερολη', 'χοληστερινη'],
  HDL: ['hdl', 'hdl cholesterol', 'hdl χοληστερολη', 'hdl χοληστερινη'],
  LDL: ['ldl', 'ldl cholesterol', 'ldl χοληστερολη', 'ldl χοληστερινη'],
  TRIGLYCERIDES: ['triglycerides', 'tg', 'trig', 'τριγλυκεριδια', 'τριγλυκερινη'],
  SGOT_AST: ['ast', 'sgot', 'sgot ast', 'ast sgot', 'ασπαρτικη αμινοτρανσφεραση', 'aspartate aminotransferase'],
  SGPT_ALT: ['alt', 'sgpt', 'sgpt alt', 'alt sgpt', 'αλανινικη αμινοτρανσφεραση', 'alanine aminotransferase'],
  GGT: ['ggt', 'γgt', 'γ-gt', 'gamma gt', 'gamma glutamyl transferase', 'γglut'],
  ALP: ['alp', 'alkaline phosphatase', 'αλκαλικη φωσφαταση'],
  TOTAL_BILIRUBIN: ['bilirubin', 'total bilirubin', 'ολικη χολερυθρινη', 'χολερυθρινη'],
  DIRECT_BILIRUBIN: ['direct bilirubin', 'αμεση χολερυθρινη'],
  TOTAL_PROTEIN: ['total protein', 'protein', 'ολικη πρωτεινη', 'ολικες πρωτεινες'],
  ALBUMIN: ['albumin', 'αλβουμινη', 'λευκωματινη'],
  LDH: ['ldh', 'ldh-p', 'γαλακτικη αφυδρογοναση'],
  CK: ['ck', 'cpk', 'creatine kinase', 'κρεατινοφωσφοκινηση'],
  CK_MB: ['ck mb', 'ckmb', 'cpk mb', 'cpkmb'],
  TROPONIN_I: ['troponin', 'troponin i', 'troponini', 'ctni', 'ctnl', 'τροπονινη', 'τροπονινη i'],
  BNP: ['bnp', 'nt probnp', 'pro bnp'],
  AMYLASE: ['amylase', 'αμυλαση'],
  LIPASE: ['lipase', 'λιπαση'],
  SODIUM: ['sodium', 'na', 'νατριο', 'natrium'],
  POTASSIUM: ['potassium', 'k', 'καλιο', 'kalium'],
  CHLORIDE: ['chloride', 'cl', 'χλωριο'],
  CALCIUM: ['calcium', 'ca', 'ασβεστιο'],
  MAGNESIUM: ['magnesium', 'mg', 'μαγνησιο'],
  PHOSPHORUS: ['phosphorus', 'phosphate', 'p', 'φωσφορος', 'ανιοργανος φωσφορος'],
  TSH: ['tsh', 'θυρεοειδοτροπος ορμονη', 'θυρεοειδοτροπος'],
  FT3: ['ft3', 't3', 'τριιωδοθυρονινη'],
  FT4: ['ft4', 't4', 'θυροξινη'],
  CRP: ['crp', 'hs crp', 'c reactive protein', 'c reactive protein crp'],
  FERRITIN: ['ferritin', 'φερριτινη'],
  IRON: ['iron', 'serum iron', 'σιδηρος', 'σιδηρος ορου'],
  TIBC: ['tibc', 'σιδηροδεσμευτικη ικανοτητα'],
  B12: ['b12', 'vitamin b12', 'β12', 'βιταμινη b12', 'cobalamin'],
  FOLATE: ['folate', 'folic acid', 'φολικο οξυ', 'φυλλικο οξυ'],
  PSA: ['psa', 'psa ολικο'],
  AFP: ['afp', 'αλφα εμβρυικη'],
  CEA: ['cea'],
  VITAMIN_D: ['vitamin d', '25 oh vitamin d', 'βιταμινη d', '25 υδροξυ βιταμινη d'],
  PT: ['pt', 'χρονος προθρομβινης'],
  INR: ['inr'],
  PTT: ['ptt', 'aptt'],
  FIBRINOGEN: ['fibrinogen', 'ινοδογονο'],
};

const NAME_TO_CODE: Map<string, string> = new Map();
for (const [code, aliases] of Object.entries(CODE_ALIASES)) {
  NAME_TO_CODE.set(normalizeName(code), code);
  for (const alias of aliases) {
    NAME_TO_CODE.set(normalizeName(alias), code);
  }
}

const LONGEST_ALIASES: Array<[string, string]> = Array.from(NAME_TO_CODE.entries())
  .filter(([key]) => key.length >= 6)
  .sort((a, b) => b[0].length - a[0].length);

const LOINC_TO_CODE: Record<string, string> = {
  '6690-2': 'WBC',
  '26464-8': 'WBC',
  '789-8': 'RBC',
  '718-7': 'HGB',
  '4544-3': 'HCT',
  '777-3': 'PLT',
  '787-2': 'MCV',
  '785-6': 'MCH',
  '786-4': 'MCHC',
  '788-0': 'RDW',
  '30341-2': 'ESR',
  '4537-7': 'ESR',
  '2345-7': 'GLUCOSE',
  '1558-6': 'GLUCOSE',
  '4548-4': 'HBA1C',
  '2160-0': 'CREATININE',
  '3094-0': 'UREA',
  '14933-6': 'URIC_ACID',
  '3084-1': 'URIC_ACID',
  '2093-3': 'TOTAL_CHOLESTEROL',
  '14646-4': 'TOTAL_CHOLESTEROL',
  '2085-9': 'HDL',
  '2089-1': 'LDL',
  '13457-7': 'LDL',
  '2571-8': 'TRIGLYCERIDES',
  '1742-6': 'SGPT_ALT',
  '1920-8': 'SGOT_AST',
  '2324-2': 'GGT',
  '6768-6': 'ALP',
  '1975-2': 'TOTAL_BILIRUBIN',
  '1968-7': 'DIRECT_BILIRUBIN',
  '1751-7': 'ALBUMIN',
  '2885-2': 'TOTAL_PROTEIN',
  '2532-0': 'LDH',
  '2157-6': 'CK',
  '13969-1': 'CK_MB',
  '10839-9': 'TROPONIN_I',
  '3097-3': 'BNP',
  '1798-8': 'AMYLASE',
  '3040-3': 'LIPASE',
  '2951-2': 'SODIUM',
  '2823-3': 'POTASSIUM',
  '2075-0': 'CHLORIDE',
  '17861-6': 'CALCIUM',
  '2601-3': 'MAGNESIUM',
  '2777-1': 'PHOSPHORUS',
  '3016-3': 'TSH',
  '3051-0': 'FT3',
  '3024-7': 'FT4',
  '1988-5': 'CRP',
  '2276-4': 'FERRITIN',
  '2498-4': 'IRON',
  '2500-7': 'TIBC',
  '2132-9': 'B12',
  '2284-8': 'FOLATE',
  '2857-1': 'PSA',
  '1834-1': 'AFP',
  '2039-6': 'CEA',
  '5902-2': 'PT',
  '6301-6': 'INR',
  '3173-2': 'PTT',
  '3255-7': 'FIBRINOGEN',
};

function resolveTestCode(loinc: string | undefined, name: string | undefined): string {
  const loincKey = String(loinc || '').trim().toUpperCase();
  if (loincKey && LOINC_TO_CODE[loincKey]) return LOINC_TO_CODE[loincKey];

  const raw = String(name || '').trim();
  if (raw) {
    const direct = NAME_TO_CODE.get(normalizeName(raw));
    if (direct) return direct;

    // Παραλλαγές: χωρίς παρενθέσεις π.χ. «Αιμοσφαιρίνη (HGB)»
    const withoutParens = raw.replace(/\([^)]*\)/g, ' ').trim();
    const fromWithout = NAME_TO_CODE.get(normalizeName(withoutParens));
    if (fromWithout) return fromWithout;

    // Περιεχόμενο παρενθέσεων π.χ. «Αιμοσφαιρίνη (HGB)»
    const parenMatches = raw.match(/\(([^)]+)\)/g) || [];
    for (const part of parenMatches) {
      const inner = part.slice(1, -1);
      const fromParen = NAME_TO_CODE.get(normalizeName(inner));
      if (fromParen) return fromParen;
    }

    // Contains match για μεγάλα aliases
    const normalized = normalizeName(raw);
    for (const [alias, code] of LONGEST_ALIASES) {
      if (normalized.includes(alias)) return code;
    }
  }

  if (loincKey) return `LOINC_${loincKey}`;
  const fallback = normalizeName(raw).toUpperCase();
  return fallback || 'UNKNOWN';
}

// ============================================================
// Κατηγοριοποίηση
// ============================================================

const HEMATOLOGY_CODES = new Set(['WBC', 'RBC', 'HGB', 'HCT', 'PLT', 'MCV', 'MCH', 'MCHC', 'RDW', 'FERRITIN', 'IRON', 'TIBC', 'B12', 'FOLATE']);
const COAGULATION_CODES = new Set(['PT', 'PTT', 'INR', 'FIBRINOGEN']);
const LIPID_CODES = new Set(['TOTAL_CHOLESTEROL', 'HDL', 'LDL', 'TRIGLYCERIDES']);
const THYROID_CODES = new Set(['TSH', 'FT3', 'FT4']);
const CARDIAC_CODES = new Set(['TROPONIN_I', 'BNP', 'CK_MB']);
const TUMOR_CODES = new Set(['PSA', 'AFP', 'CEA']);

function inferCategory(code: string, examCategory?: string): TestCategory {
  const upper = code.toUpperCase();
  if (HEMATOLOGY_CODES.has(upper)) return TestCategory.HEMATOLOGY;
  if (COAGULATION_CODES.has(upper)) return TestCategory.COAGULATION;
  if (LIPID_CODES.has(upper)) return TestCategory.LIPID_PROFILE;
  if (THYROID_CODES.has(upper)) return TestCategory.THYROID;
  if (CARDIAC_CODES.has(upper)) return TestCategory.CARDIAC;
  if (TUMOR_CODES.has(upper)) return TestCategory.TUMOR_MARKERS;
  if (upper.startsWith('URINE')) return TestCategory.URINALYSIS;

  const cat = normalizeName(examCategory || '');
  if (cat.includes('αιματολ')) return TestCategory.HEMATOLOGY;
  if (cat.includes('πηκτικ')) return TestCategory.COAGULATION;
  if (cat.includes('λιπιδ')) return TestCategory.LIPID_PROFILE;
  if (cat.includes('θυρεοειδ')) return TestCategory.THYROID;
  if (cat.includes('ορμον')) return TestCategory.HORMONES;
  if (cat.includes('καρδιο')) return TestCategory.CARDIAC;
  if (cat.includes('ουρων')) return TestCategory.URINALYSIS;
  if (cat.includes('ανοσολ')) return TestCategory.IMMUNOLOGY;
  if (cat.includes('μικροβιολ')) return TestCategory.MICROBIOLOGY;
  if (cat.includes('καρκιν')) return TestCategory.TUMOR_MARKERS;
  return TestCategory.BIOCHEMISTRY;
}

// ============================================================
// Parsing τιμών & εύρους αναφοράς
// ============================================================

function parseNumericValue(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const text = String(raw).trim();
  if (!text) return null;
  const normalized = text.replace(/,/g, '.').replace(/\s+/g, '');
  const match = normalized.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

function parseReferenceRangeString(raw: string | undefined): ReferenceRange | undefined {
  if (!raw) return undefined;
  const text = String(raw).replace(/\u00a0/g, ' ').trim();
  if (!text) return undefined;

  const toNum = (s: string) => Number(s.replace(',', '.'));
  const rangeMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(?:-|–|—|to|έως|εως|μέχρι|μεχρι)\s*(\d+(?:[.,]\d+)?)/i);
  if (rangeMatch) {
    const low = toNum(rangeMatch[1]);
    const high = toNum(rangeMatch[2]);
    if (Number.isFinite(low) && Number.isFinite(high) && high >= low) {
      return { low, high, unit: '' };
    }
  }

  const upperMatch = text.match(/(?:<=|≤|<)\s*(\d+(?:[.,]\d+)?)/);
  if (upperMatch) {
    const high = toNum(upperMatch[1]);
    if (Number.isFinite(high)) return { low: 0, high, unit: '' };
  }

  const lowerMatch = text.match(/(?:>=|≥|>)\s*(\d+(?:[.,]\d+)?)/);
  if (lowerMatch) {
    const low = toNum(lowerMatch[1]);
    if (Number.isFinite(low)) return { low, high: Math.max(low * 20, low + 100), unit: '' };
  }

  return undefined;
}

/** Εναλλακτικά κλειδιά default ranges όταν ο κανονικός κωδικός δεν έχει δικό του */
const RANGE_KEY_FALLBACKS: Record<string, string[]> = {
  GLUCOSE: ['GLUCOSE_FASTING', 'GLUCOSE_RANDOM'],
  ESR: ['ESR_MALE', 'ESR_FEMALE'],
  HGB: ['HGB_MALE', 'HGB_FEMALE'],
  RBC: ['RBC_MALE', 'RBC_FEMALE'],
  HCT: ['HCT_MALE', 'HCT_FEMALE'],
  CREATININE: ['CREATININE_MALE', 'CREATININE_FEMALE'],
  URIC_ACID: ['URIC_ACID_MALE', 'URIC_ACID_FEMALE'],
};

function resolveReferenceRange(
  code: string,
  patient: Patient,
  providedRange?: string
): ReferenceRange | undefined {
  const parsed = parseReferenceRangeString(providedRange);
  if (parsed) return parsed;

  const fromDefaults = referenceRangeManager.getRangeForPatient(code, patient);
  if (fromDefaults) return fromDefaults;

  const upper = code.toUpperCase();
  if (upper.startsWith('LOINC_')) return undefined;

  for (const fallbackKey of RANGE_KEY_FALLBACKS[upper] || []) {
    const range = referenceRangeManager.getRangeForPatient(fallbackKey, patient);
    if (range) return range;
  }

  const byGender = referenceRangeManager.getGenderSpecificRange(upper, patient.gender);
  return byGender || undefined;
}

// ============================================================
// Μετατροπή εξετάσεων → LabResult[]
// ============================================================

interface SourceRef {
  key: string;
  examId: string;
  referralId?: string;
  parameterIndex?: number;
  parameterName?: string;
}

interface ConversionResult {
  results: LabResult[];
  sources: Map<string, SourceRef>;
}

function examDateOf(exam: Exam): string {
  const raw = (exam as any).examDate || (exam as any).updatedAt || (exam as any).createdAt || '';
  if (!raw) return new Date().toISOString();
  return String(raw);
}

function normalizeGender(raw: unknown): Gender {
  const value = String(raw || '').trim().toUpperCase();
  if (value === 'MALE' || value === 'M' || value === 'ΑΝΔΡΑΣ' || value === 'ΑΝΔΡΑΣ/ΓΥΝΑΙΚΑ') return Gender.MALE;
  if (value === 'FEMALE' || value === 'F' || value === 'ΓΥΝΑΙΚΑ') return Gender.FEMALE;
  return Gender.OTHER;
}

function toCorePatient(raw: any, fallbackId: string, fallbackName?: string): Patient {
  const [firstFromName, ...rest] = String(raw?.firstName || fallbackName || '').split(' ');
  return {
    id: raw?.id || fallbackId,
    firstName: raw?.firstName || firstFromName || '',
    lastName: raw?.lastName || rest.join(' ') || '',
    dateOfBirth: raw?.dateOfBirth || raw?.birthDate || '',
    gender: normalizeGender(raw?.gender),
  };
}

function buildLabResult(
  exam: Exam,
  patient: Patient,
  code: string,
  name: string,
  rawValue: unknown,
  unit: string,
  providedRange: string | undefined,
  id: string
): LabResult | null {
  const value = parseNumericValue(rawValue);
  if (value === null) return null;

  const referenceRange = resolveReferenceRange(code, patient, providedRange);
  const severity = referenceRange
    ? determineSeverity(value, referenceRange)
    : SeverityLevel.NORMAL;
  const date = examDateOf(exam);
  const category = inferCategory(code, exam.category);

  const test: LabTest = {
    id: code,
    code,
    name: name || code,
    category,
    unit: unit || '',
  };

  return {
    id,
    testId: test.id,
    test,
    patientId: patient.id,
    value,
    unit: unit || '',
    collectionDate: date,
    receivedDate: date,
    reportedDate: date,
    referenceRange,
    severity,
    isAbnormal: severity !== SeverityLevel.NORMAL,
    isCritical: CRITICAL_SEVERITIES.includes(severity),
  };
}

function convertExams(exams: Exam[], patient: Patient): ConversionResult {
  const results: LabResult[] = [];
  const sources = new Map<string, SourceRef>();

  for (const exam of exams) {
    if (!exam || String(exam.status) === 'cancelled') continue;

    const params = Array.isArray(exam.parameters) ? exam.parameters : [];
    let addedForExam = 0;

    params.forEach((param, idx) => {
      if (!param || param.result === undefined || param.result === null || String(param.result).trim() === '') return;
      const code = resolveTestCode(param.loincNum, param.name);
      const id = `${exam.id}:${idx}`;
      const result = buildLabResult(
        exam,
        patient,
        code,
        param.name || exam.name || code,
        param.result,
        param.unit || exam.unit || '',
        param.referenceRange,
        id
      );
      if (!result) return;
      results.push(result);
      sources.set(id, {
        key: `${exam.id}:${idx}`,
        examId: exam.id,
        referralId: exam.referralId,
        parameterIndex: idx,
        parameterName: param.name,
      });
      addedForExam++;
    });

    if (addedForExam === 0 && exam.result !== undefined && exam.result !== null && String(exam.result).trim() !== '') {
      const code = resolveTestCode(exam.loincCode, exam.name);
      const id = `${exam.id}`;
      const result = buildLabResult(
        exam,
        patient,
        code,
        exam.name || code,
        exam.result,
        exam.unit || '',
        exam.referenceRange,
        id
      );
      if (result) {
        results.push(result);
        sources.set(id, { key: `${exam.id}`, examId: exam.id, referralId: exam.referralId });
      }
    }
  }

  return { results, sources };
}

// ============================================================
// Public API
// ============================================================

export interface ReferralAnalysisFlag {
  key: string;
  examId: string;
  parameterIndex?: number;
  parameterName?: string;
  testCode: string;
  testName: string;
  value: number;
  unit: string;
  severity: SeverityLevel;
  isCritical: boolean;
  interpretation: string;
  recommendations: string[];
  referenceRange?: ReferenceRange;
}

export interface ReferralAnalysisSeriesPoint {
  date: string;
  value: number;
  unit: string;
  referralId: string;
  examId?: string;
  isCurrent: boolean;
}

export interface ReferralAnalysisSeries {
  testCode: string;
  testName: string;
  unit: string;
  points: ReferralAnalysisSeriesPoint[];
  referenceRange?: { low: number; high: number };
  changePercent?: number;
}

export interface ReferralAnalysisHistorySummary {
  previousReferrals: number;
  previousResults: number;
  from?: string;
  to?: string;
  repeatedTests: number;
}

export interface ReferralAnalysisResponse {
  referralId: string;
  analyzedAt: string;
  resultCount: number;
  ruleBased: {
    summary: string;
    counts: {
      total: number;
      normal: number;
      borderline: number;
      abnormal: number;
      critical: number;
    };
    analyses: AnalysisResult[];
  };
  mlAnalysis: MLAnalysisResult;
  flags: ReferralAnalysisFlag[];
  historyUsed: number;
  series: ReferralAnalysisSeries[];
  historySummary: ReferralAnalysisHistorySummary;
}

export class ReferralAnalysisError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

export async function analyzeReferralResults(referralId: string): Promise<ReferralAnalysisResponse> {
  const referral = await dbService.getReferral(referralId);
  if (!referral) {
    throw new ReferralAnalysisError('Το παραπεμπτικό δεν βρέθηκε', 'REFERRAL_NOT_FOUND');
  }

  const rawPatient: any = await dbService.getPatient(referral.patientId);
  const patient = toCorePatient(rawPatient, referral.patientId, referral.patientName);

  const referralExams = await dbService.listExams(referralId);
  const current = convertExams(referralExams, patient);

  // Ιστορικά αποτελέσματα ασθενούς (εξαιρείται το τρέχον παραπεμπτικό)
  const allPatientExams = await dbService.listExams(undefined, undefined, referral.patientId);
  const historicalExams = allPatientExams.filter(e => e && e.referralId !== referralId);
  const historical = convertExams(historicalExams, patient);

  const historicalByCode: Record<string, LabResult[]> = {};
  for (const result of historical.results) {
    const key = result.test.code.toUpperCase();
    if (!historicalByCode[key]) historicalByCode[key] = [];
    historicalByCode[key].push(result);
  }
  const historyUsed = Object.keys(historicalByCode).length;

  const analyses = current.results.length > 0
    ? ruleEngine.analyzeMultiple(current.results, patient)
    : [];
  const summary = ruleEngine.generateSummary(analyses);

  const mlAnalysis = mlEngine.analyze(current.results, historicalByCode);

  const counts = {
    total: analyses.length,
    normal: 0,
    borderline: 0,
    abnormal: 0,
    critical: 0,
  };
  for (const a of analyses) {
    switch (a.severity) {
      case SeverityLevel.NORMAL:
        counts.normal++;
        break;
      case SeverityLevel.BORDERLINE_LOW:
      case SeverityLevel.BORDERLINE_HIGH:
        counts.borderline++;
        break;
      case SeverityLevel.CRITICAL_LOW:
      case SeverityLevel.CRITICAL_HIGH:
        counts.critical++;
        break;
      default:
        counts.abnormal++;
        break;
    }
  }

  const analysesById = new Map(analyses.map(a => [a.labResult.id, a]));
  const flags: ReferralAnalysisFlag[] = current.results.map(result => {
    const source = current.sources.get(result.id);
    const analysis = analysesById.get(result.id);
    const severity = analysis?.severity ?? result.severity;
    return {
      key: source?.key || result.id,
      examId: source?.examId || '',
      parameterIndex: source?.parameterIndex,
      parameterName: source?.parameterName,
      testCode: result.test.code,
      testName: result.test.name,
      value: result.value,
      unit: result.unit,
      severity,
      isCritical: isCritical(severity),
      interpretation: analysis?.interpretation || '',
      recommendations: analysis?.recommendations || [],
      referenceRange: result.referenceRange,
    };
  });

  // ============================================================
  // Ιστορικό: διαχρονική πορεία τιμών ανά εξέταση (για γράφημα)
  // ============================================================
  interface SeriesAccumulator {
    testCode: string;
    testName: string;
    unit: string;
    points: ReferralAnalysisSeriesPoint[];
    referenceRange?: { low: number; high: number };
  }
  const seriesMap = new Map<string, SeriesAccumulator>();

  const collectPoint = (
    result: LabResult,
    referralIdOfResult: string,
    source: SourceRef | undefined,
    isCurrent: boolean
  ) => {
    if (!Number.isFinite(result.value)) return;
    const code = result.test.code.toUpperCase();
    let acc = seriesMap.get(code);
    if (!acc) {
      acc = {
        testCode: result.test.code,
        testName: result.test.name,
        unit: result.unit || '',
        points: [],
      };
      seriesMap.set(code, acc);
    }
    if (isCurrent) {
      acc.testName = result.test.name || acc.testName;
      if (result.unit) acc.unit = result.unit;
      if (result.referenceRange) {
        acc.referenceRange = { low: result.referenceRange.low, high: result.referenceRange.high };
      }
    } else if (!acc.referenceRange && result.referenceRange) {
      acc.referenceRange = { low: result.referenceRange.low, high: result.referenceRange.high };
    }
    const date = String(result.collectionDate || '').slice(0, 10);
    acc.points.push({
      date,
      value: result.value,
      unit: result.unit || acc.unit,
      referralId: referralIdOfResult,
      examId: source?.examId,
      isCurrent,
    });
  };

  for (const result of historical.results) {
    const source = historical.sources.get(result.id);
    collectPoint(result, source?.referralId || '', source, false);
  }
  for (const result of current.results) {
    const source = current.sources.get(result.id);
    collectPoint(result, referralId, source, true);
  }

  const series: ReferralAnalysisSeries[] = [];
  for (const acc of seriesMap.values()) {
    const hasCurrent = acc.points.some(p => p.isCurrent);
    const hasHistorical = acc.points.some(p => !p.isCurrent);
    if (!hasCurrent || !hasHistorical) continue;

    acc.points.sort((a, b) => {
      const byDate = a.date.localeCompare(b.date);
      if (byDate !== 0) return byDate;
      return Number(a.isCurrent) - Number(b.isCurrent);
    });

    const currentPoints = acc.points.filter(p => p.isCurrent);
    const historicalPoints = acc.points.filter(p => !p.isCurrent);
    const latestCurrent = currentPoints[currentPoints.length - 1];
    const latestHistorical = historicalPoints[historicalPoints.length - 1];
    let changePercent: number | undefined;
    if (latestCurrent && latestHistorical) {
      const prev = latestHistorical.value;
      changePercent =
        prev !== 0
          ? +(((latestCurrent.value - prev) / Math.abs(prev)) * 100).toFixed(1)
          : latestCurrent.value === 0
            ? 0
            : 100 * Math.sign(latestCurrent.value);
    }

    series.push({
      testCode: acc.testCode,
      testName: acc.testName,
      unit: acc.unit,
      points: acc.points,
      referenceRange: acc.referenceRange,
      changePercent,
    });
  }

  // Σύνοψη ιστορικού
  const previousReferralIds = new Set<string>();
  const historicalDates: string[] = [];
  for (const result of historical.results) {
    const refId = historical.sources.get(result.id)?.referralId;
    if (refId) previousReferralIds.add(refId);
    const d = String(result.collectionDate || '').slice(0, 10);
    if (d) historicalDates.push(d);
  }
  historicalDates.sort();
  const historySummary: ReferralAnalysisHistorySummary = {
    previousReferrals: previousReferralIds.size,
    previousResults: historical.results.length,
    from: historicalDates[0],
    to: historicalDates[historicalDates.length - 1],
    repeatedTests: series.length,
  };

  return {
    referralId,
    analyzedAt: new Date().toISOString(),
    resultCount: current.results.length,
    ruleBased: {
      summary,
      counts,
      analyses,
    },
    mlAnalysis,
    flags,
    historyUsed,
    series,
    historySummary,
  };
}
