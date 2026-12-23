import { LabResult, SeverityLevel, TestCategory, AnalysisResult } from '@medilab/core';
import { PatternResult } from '../models/types';

/**
 * Pattern Detector - Εντοπίζει μοτίβα σε συνδυασμούς εργαστηριακών αποτελεσμάτων.
 *
 * Αναγνωρίζει γνωστά ιατρικά patterns:
 * - Ηπατική βλάβη (AST/ALT αυξημένα)
 * - Νεφρική δυσλειτουργία
 * - Σιδηροπενική αναιμία (↓HGB, ↓MCV, ↓φερριτίνη)
 * - Μεταβολικό σύνδρομο
 * - Θυρεοειδική δυσλειτουργία
 * κ.α.
 */
export class PatternDetector {
  private patterns: PatternDefinition[] = [];

  constructor() {
    this.initializePatterns();
  }

  /**
   * Εντοπισμός patterns σε αποτελέσματα
   */
  detectPatterns(results: LabResult[]): PatternResult[] {
    const detected: PatternResult[] = [];
    const resultMap = this.buildResultMap(results);

    for (const pattern of this.patterns) {
      const evaluation = this.evaluatePattern(pattern, resultMap);
      if (!evaluation) continue;
      detected.push({
        type: pattern.type,
        label: pattern.label,
        description: pattern.description,
        confidence: evaluation.confidence,
        affectedTests: [...new Set(pattern.criteria.flatMap(c => c.codes))],
        matchedTests: evaluation.matchedTests,
        highestSeverity: evaluation.highestSeverity,
        possibleConditions: pattern.possibleConditions,
        recommendations: pattern.recommendations,
      });
    }

    // Sort by confidence descending
    return detected.sort((a, b) => b.confidence - a.confidence);
  }

  private buildResultMap(results: LabResult[]): Map<string, LabResult> {
    const map = new Map<string, LabResult>();
    for (const r of results) {
      if (!r?.test?.code) continue;
      map.set(r.test.code.toUpperCase(), r);
    }
    return map;
  }

  /** Εύρεση αποτελέσματος με υποστήριξη gender-specific κωδικών (π.χ. HGB → HGB_MALE/HGB_FEMALE) */
  private findResult(resultMap: Map<string, LabResult>, codes: string[]): LabResult | undefined {
    for (const raw of codes) {
      const code = raw.toUpperCase();
      const exact = resultMap.get(code);
      if (exact) return exact;
      const male = resultMap.get(`${code}_MALE`);
      if (male) return male;
      const female = resultMap.get(`${code}_FEMALE`);
      if (female) return female;
    }
    return undefined;
  }

  /** Βαθμός αντιστοίχισης 0..1 ανάλογα με κατεύθυνση/σοβαρότητα */
  private matchFactor(result: LabResult | undefined, direction: PatternDirection): number {
    if (!result) return 0;
    switch (result.severity) {
      case SeverityLevel.CRITICAL_HIGH:
      case SeverityLevel.HIGH:
        return direction === 'low' ? 0 : 1;
      case SeverityLevel.CRITICAL_LOW:
      case SeverityLevel.LOW:
        return direction === 'high' ? 0 : 1;
      case SeverityLevel.BORDERLINE_HIGH:
        return direction === 'low' ? 0 : 0.5;
      case SeverityLevel.BORDERLINE_LOW:
        return direction === 'high' ? 0 : 0.5;
      case SeverityLevel.ABNORMAL:
        return direction === 'any' ? 1 : 0;
      default:
        return 0;
    }
  }

  private severityRank(severity?: SeverityLevel): number {
    switch (severity) {
      case SeverityLevel.CRITICAL_LOW:
      case SeverityLevel.CRITICAL_HIGH:
        return 3;
      case SeverityLevel.LOW:
      case SeverityLevel.HIGH:
      case SeverityLevel.ABNORMAL:
        return 2;
      case SeverityLevel.BORDERLINE_LOW:
      case SeverityLevel.BORDERLINE_HIGH:
        return 1;
      default:
        return 0;
    }
  }

  private evaluatePattern(
    pattern: PatternDefinition,
    resultMap: Map<string, LabResult>
  ): { confidence: number; matchedTests: string[]; highestSeverity?: SeverityLevel } | null {
    let coreWeight = 0;
    let coreMatched = 0;
    let optionalWeight = 0;
    let optionalMatched = 0;
    const matchedTests: string[] = [];
    let highestSeverity: SeverityLevel | undefined;

    for (const criterion of pattern.criteria) {
      const weight = criterion.weight ?? 1;
      const direction = criterion.direction ?? 'any';
      const result = this.findResult(resultMap, criterion.codes);
      const factor = this.matchFactor(result, direction);

      if (criterion.optional) {
        // Τα προαιρετικά κριτήρια μετράνε μόνο όταν αντιστοιχούν (θετική υποστήριξη)
        if (factor > 0 && result) {
          optionalWeight += weight;
          optionalMatched += weight * factor;
          matchedTests.push(result.test.code.toUpperCase());
          if (this.severityRank(result.severity) > this.severityRank(highestSeverity)) {
            highestSeverity = result.severity;
          }
        }
        continue;
      }

      coreWeight += weight;
      if (factor > 0 && result) {
        coreMatched += weight * factor;
        matchedTests.push(result.test.code.toUpperCase());
        if (this.severityRank(result.severity) > this.severityRank(highestSeverity)) {
          highestSeverity = result.severity;
        }
      }
    }

    if (coreWeight === 0 || coreMatched === 0) return null;

    const confidence = (coreMatched + optionalMatched) / (coreWeight + optionalWeight);
    const threshold = pattern.threshold ?? 0.4;
    if (confidence < threshold) return null;

    return {
      confidence: Math.min(0.97, +confidence.toFixed(2)),
      matchedTests: [...new Set(matchedTests)],
      highestSeverity,
    };
  }

  private initializePatterns(): void {
    this.patterns = [
      // ======================= ΗΠΑΡ =======================
      {
        type: 'LIVER_DAMAGE',
        label: 'Ηπατοκυτταρική βλάβη',
        description: 'Ενδείξεις ηπατοκυτταρικής βλάβης με αυξημένες τρανσαμινάσες.',
        criteria: [
          { codes: ['SGOT_AST'], direction: 'high', weight: 1 },
          { codes: ['SGPT_ALT'], direction: 'high', weight: 1 },
          { codes: ['GGT'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['ALP'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['TOTAL_BILIRUBIN'], direction: 'high', weight: 0.5, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Λιπώδες ήπαρ', 'Ιογενής ηπατίτιδα', 'Αλκοολική ηπατοπάθεια', 'Φαρμακευτική ηπατοτοξικότητα'],
        recommendations: ['Υπέρηχος ήπατος', 'Έλεγχος για ηπατίτιδες', 'Διακοπή αλκοόλ'],
      },
      {
        type: 'CHOLESTATIC_PATTERN',
        label: 'Χολοστατικό μοτίβο',
        description: 'Ενδείξεις χολόστασης με αυξημένη αλκαλική φωσφατάση και/ή GGT.',
        criteria: [
          { codes: ['ALP'], direction: 'high', weight: 1 },
          { codes: ['GGT'], direction: 'high', weight: 0.75 },
          { codes: ['TOTAL_BILIRUBIN'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['DIRECT_BILIRUBIN'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['SGOT_AST'], direction: 'high', weight: 0.25, optional: true },
          { codes: ['SGPT_ALT'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.6,
        possibleConditions: ['Απόφραξη χοληφόρων', 'Χολολιθίαση', 'Φαρμακευτική χολόσταση', 'Πρωτοπαθής χολαγγειίτιδα'],
        recommendations: ['Υπέρηχος ήπατος/χοληφόρων', 'Έλεγχος για χολολιθίαση', 'Έλεγχος φαρμακευτικής αγωγής'],
      },

      // ======================= ΑΙΜΑΤΟΛΟΓΙΑ =======================
      {
        type: 'IRON_DEFICIENCY_ANEMIA',
        label: 'Μικροκυτταρική αναιμία (πιθανή σιδηροπενική)',
        description: 'Μοτίβο μικροκυτταρικής αναιμίας με χαμηλή αιμοσφαιρίνη και χαμηλό MCV.',
        criteria: [
          { codes: ['HGB'], direction: 'low', weight: 1 },
          { codes: ['MCV'], direction: 'low', weight: 1 },
          { codes: ['MCH'], direction: 'low', weight: 0.5, optional: true },
          { codes: ['FERRITIN'], direction: 'low', weight: 0.5, optional: true },
          { codes: ['IRON'], direction: 'low', weight: 0.5, optional: true },
          { codes: ['TIBC'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['RDW'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.6,
        possibleConditions: ['Σιδηροπενική αναιμία', 'Χρόνια νόσος', 'Θαλασσαιμία'],
        recommendations: ['Μέτρηση φερριτίνης', 'Έλεγχος σιδήρου', 'Διατροφική αξιολόγηση'],
      },
      {
        type: 'IRON_DEFICIENCY',
        label: 'Σιδηροπενία',
        description: 'Χαμηλά αποθέματα/επίπεδα σιδήρου με μειωμένη φερριτίνη και/ή σίδηρο.',
        criteria: [
          { codes: ['FERRITIN'], direction: 'low', weight: 1 },
          { codes: ['IRON'], direction: 'low', weight: 1 },
          { codes: ['TIBC'], direction: 'high', weight: 0.75, optional: true },
          { codes: ['HGB'], direction: 'low', weight: 0.5, optional: true },
          { codes: ['MCV'], direction: 'low', weight: 0.5, optional: true },
        ],
        threshold: 0.5,
        possibleConditions: ['Σιδηροπενία', 'Σιδηροπενική αναιμία', 'Χρόνια απώλεια αίματος'],
        recommendations: ['Διερεύνηση πηγής απώλειας αίματος (γαστρεντερολογικός έλεγχος)', 'Χορήγηση σιδήρου', 'Επανέλεγχος σε 2-3 μήνες'],
      },
      {
        type: 'MACROCYTIC_ANEMIA',
        label: 'Μακροκυτταρική αναιμία',
        description: 'Μοτίβο μακροκυτταρικής αναιμίας με χαμηλή αιμοσφαιρίνη και υψηλό MCV.',
        criteria: [
          { codes: ['HGB'], direction: 'low', weight: 1 },
          { codes: ['MCV'], direction: 'high', weight: 1 },
          { codes: ['MCH'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['B12'], direction: 'low', weight: 0.5, optional: true },
          { codes: ['FOLATE'], direction: 'low', weight: 0.5, optional: true },
        ],
        threshold: 0.6,
        possibleConditions: ['Αναιμία από έλλειψη B12/φυλλικού', 'Αλκοολισμός', 'Υποθυρεοειδισμός', 'Μυελοδυσπλαστικό σύνδρομο'],
        recommendations: ['Μέτρηση B12 και φυλλικού', 'Έλεγχος θυρεοειδικής λειτουργίας', 'Έλεγχος αλκοολικής κατανάλωσης'],
      },
      {
        type: 'HEMOLYTIC_ANEMIA',
        label: 'Αιμολυτικό μοτίβο',
        description: 'Αναιμία με ενδείξεις αιμόλυσης (↑LDH, ↑χολερυθρίνη).',
        criteria: [
          { codes: ['HGB'], direction: 'low', weight: 2 },
          { codes: ['LDH'], direction: 'high', weight: 1 },
          { codes: ['TOTAL_BILIRUBIN'], direction: 'high', weight: 1 },
          { codes: ['RETICULOCYTES'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['HAPToglobin', 'HAPTOGLOBIN'], direction: 'low', weight: 0.5, optional: true },
        ],
        threshold: 0.55,
        possibleConditions: ['Αιμολυτική αναιμία', 'Αυτοάνοση αιμολυτική αναιμία', 'Μικροαγγειοπαθητική αιμόλυση', 'Έλλειψη G6PD'],
        recommendations: ['Έλεγχος δικτυοερυθροκυττάρων', 'Έλεγχος άμεσου Coombs', 'Μέτρηση απτοσφαιρίνης', 'Παραπομπή σε αιματολόγο'],
      },
      {
        type: 'POLYCYTHEMIA',
        label: 'Πολυκυτταραιμία / υψηλός αιματοκρίτης',
        description: 'Αυξημένη αιμοσφαιρίνη και/ή αιματοκρίτης και/ή ερυθρά αιμοσφαίρια.',
        criteria: [
          { codes: ['HGB'], direction: 'high', weight: 1 },
          { codes: ['HCT'], direction: 'high', weight: 1 },
          { codes: ['RBC'], direction: 'high', weight: 0.5 },
          { codes: ['PLT'], direction: 'high', weight: 0.25, optional: true },
          { codes: ['WBC'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.38,
        possibleConditions: ['Πολυκυτταραιμία', 'Χρόνια υποξία', 'Κάπνισμα', 'Αιμοσυμπύκνωση'],
        recommendations: ['Έλεγχος EPO', 'Έλεγχος JAK2', 'Αξιολόγηση καπνίσματος/υποξίας', 'Υπέρηχος σπλήνα'],
      },
      {
        type: 'PANCYTOPENIA',
        label: 'Πανκυτταροπενία',
        description: 'Ταυτόχρονη μείωση αιμοσφαιρίνης, λευκών και αιμοπεταλίων.',
        criteria: [
          { codes: ['HGB'], direction: 'low', weight: 1 },
          { codes: ['WBC'], direction: 'low', weight: 1 },
          { codes: ['PLT'], direction: 'low', weight: 1 },
          { codes: ['RDW'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.75,
        possibleConditions: ['Απλαστική αναιμία', 'Οξεία λευχαιμία', 'Έλλειψη B12/φυλλικού', 'Μυελική διήθηση', 'Φαρμακευτική μυελοτοξικότητα'],
        recommendations: ['Άμεση αιματολογική εκτίμηση', 'Επίχρισμα αίματος', 'Εξέταση μυελού των οστών', 'Έλεγχος φαρμάκων'],
      },

      // ======================= ΝΕΦΡΟΙ / ΗΛΕΚΤΡΟΛΥΤΕΣ =======================
      {
        type: 'RENAL_IMPAIRMENT',
        label: 'Νεφρική δυσλειτουργία',
        description: 'Ενδείξεις νεφρικής δυσλειτουργίας με αυξημένη κρεατινίνη και/ή ουρία.',
        criteria: [
          { codes: ['CREATININE'], direction: 'high', weight: 1 },
          { codes: ['UREA'], direction: 'high', weight: 1 },
          { codes: ['POTASSIUM'], direction: 'high', weight: 0.4, optional: true },
          { codes: ['PHOSPHORUS'], direction: 'high', weight: 0.4, optional: true },
          { codes: ['SODIUM'], direction: 'low', weight: 0.2, optional: true },
          { codes: ['ALBUMIN'], direction: 'low', weight: 0.2, optional: true },
          { codes: ['CALCIUM'], direction: 'low', weight: 0.2, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Χρόνια νεφρική νόσος', 'Οξεία νεφρική βλάβη', 'Αφυδάτωση', 'Νεφροτοξικά φάρμακα'],
        recommendations: ['Υπολογισμός eGFR', '24ωρη συλλογή ούρων', 'Υπέρηχος νεφρών', 'Παραπομπή σε νεφρολόγο'],
      },
      {
        type: 'DEHYDRATION_PATTERN',
        label: 'Αφυδάτωση / αιμοσυμπύκνωση',
        description: 'Συνδυασμός υψηλού αιματοκρίτη/ουρίας με πιθανή αιμοσυμπύκνωση.',
        criteria: [
          { codes: ['HCT'], direction: 'high', weight: 1 },
          { codes: ['UREA'], direction: 'high', weight: 1 },
          { codes: ['TOTAL_PROTEIN'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['SODIUM'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['CREATININE'], direction: 'high', weight: 0.5, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Αφυδάτωση', 'Απώλεια υγρών', 'Πολυκυτταραιμία'],
        recommendations: ['Αξιολόγηση ενυδάτωσης', 'Επανάληψη μετά από ενυδάτωση', 'Έλεγχος ηλεκτρολυτών'],
      },

      // ======================= ΜΕΤΑΒΟΛΙΚΑ / ΛΙΠΙΔΙΑ =======================
      {
        type: 'METABOLIC_SYNDROME',
        label: 'Μεταβολικό σύνδρομο',
        description: 'Μοτίβο μεταβολικού συνδρόμου με διαταραχές γλυκόζης και λιπιδίων.',
        criteria: [
          { codes: ['GLUCOSE', 'GLUCOSE_FASTING'], direction: 'high', weight: 1 },
          { codes: ['TRIGLYCERIDES'], direction: 'high', weight: 1 },
          { codes: ['HDL'], direction: 'low', weight: 1 },
          { codes: ['HBA1C'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['LDL'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.6,
        possibleConditions: ['Μεταβολικό σύνδρομο', 'Σακχαρώδης διαβήτης τύπου 2', 'Παχυσαρκία'],
        recommendations: ['Μέτρηση HbA1c', 'Διατροφική παρέμβαση', 'Εκτίμηση καρδιαγγειακού κινδύνου', 'Αύξηση φυσικής δραστηριότητας'],
      },
      {
        type: 'DIABETES_MELLITUS',
        label: 'Υπεργλυκαιμία / πιθανός διαβήτης',
        description: 'Αυξημένη γλυκόζη και/ή HbA1c ενδεικτική διαβήτη.',
        criteria: [
          { codes: ['GLUCOSE_FASTING', 'GLUCOSE'], direction: 'high', weight: 1 },
          { codes: ['HBA1C'], direction: 'high', weight: 1 },
          { codes: ['TRIGLYCERIDES'], direction: 'high', weight: 0.25, optional: true },
          { codes: ['HDL'], direction: 'low', weight: 0.25, optional: true },
          { codes: ['CREATININE'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.45,
        possibleConditions: ['Σακχαρώδης διαβήτης τύπου 2', 'Προδιαβήτης', 'Διαταραχή γλυκόζης νηστείας'],
        recommendations: ['Επιβεβαίωση με δεύτερη μέτρηση', 'Μέτρηση HbA1c', 'Παραπομπή σε ενδοκρινολόγο/διαβητολόγο'],
      },
      {
        type: 'DYSLIPIDEMIA',
        label: 'Δυσλιπιδαιμία',
        description: 'Αθηρογόνο λιπιδαιμικό προφίλ με αυξημένη χοληστερίνη/LDL/τριγλυκερίδια ή χαμηλή HDL.',
        criteria: [
          { codes: ['TOTAL_CHOLESTEROL'], direction: 'high', weight: 1 },
          { codes: ['LDL'], direction: 'high', weight: 1 },
          { codes: ['TRIGLYCERIDES'], direction: 'high', weight: 0.75 },
          { codes: ['HDL'], direction: 'low', weight: 0.75 },
        ],
        threshold: 0.2,
        possibleConditions: ['Υπερχοληστερολαιμία', 'Μικτή υπερλιπιδαιμία', 'Υπερτριγλυκεριδαιμία', 'Οικογενής δυσλιπιδαιμία'],
        recommendations: ['Πλήρες λιπιδαιμικό προφίλ', 'Εκτίμηση καρδιαγγειακού κινδύνου', 'Διατροφική παρέμβαση', 'Επανέλεγχος σε 3 μήνες'],
      },
      {
        type: 'CARDIOVASCULAR_RISK',
        label: 'Αυξημένος καρδιαγγειακός κίνδυνος',
        description: 'Συνδυασμός αθηρογόνων λιπιδίων και μεταβολικών/φλεγμονωδών δεικτών.',
        criteria: [
          { codes: ['LDL'], direction: 'high', weight: 1 },
          { codes: ['HDL'], direction: 'low', weight: 1 },
          { codes: ['TRIGLYCERIDES'], direction: 'high', weight: 1 },
          { codes: ['CRP'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['GLUCOSE', 'GLUCOSE_FASTING'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['HBA1C'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.6,
        possibleConditions: ['Αυξημένος καρδιαγγειακός κίνδυνος', 'Αθηροσκλήρωση', 'Μεταβολικό σύνδρομο'],
        recommendations: ['Εκτίμηση καρδιαγγειακού κινδύνου (SCORE2)', 'Ρύθμιση αρτηριακής πίεσης', 'Διατροφική/φαρμακευτική παρέμβαση'],
      },
      {
        type: 'HYPERURICEMIA',
        label: 'Υπερουριχαιμία',
        description: 'Αυξημένο ουρικό οξύ με πιθανή μεταβολική συσχέτιση.',
        criteria: [
          { codes: ['URIC_ACID'], direction: 'high', weight: 1 },
          { codes: ['CREATININE'], direction: 'high', weight: 0.3, optional: true },
          { codes: ['TRIGLYCERIDES'], direction: 'high', weight: 0.3, optional: true },
          { codes: ['GLUCOSE', 'GLUCOSE_FASTING'], direction: 'high', weight: 0.3, optional: true },
          { codes: ['CRP'], direction: 'high', weight: 0.2, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Υπερουριχαιμία', 'Ουρική αρθρίτιδα', 'Νεφρική υπολειτουργία', 'Μεταβολικό σύνδρομο'],
        recommendations: ['Εκτίμηση για ουρική αρθρίτιδα', 'Έλεγχος νεφρικής λειτουργίας', 'Διατροφική παρέμβαση'],
      },
      {
        type: 'VITAMIN_D_DEFICIENCY',
        label: 'Έλλειψη βιταμίνης D',
        description: 'Χαμηλή βιταμίνη D με πιθανές οστικές/μεταβολικές επιπτώσεις.',
        criteria: [
          { codes: ['VITAMIN_D'], direction: 'low', weight: 1 },
          { codes: ['CALCIUM'], direction: 'low', weight: 0.3, optional: true },
          { codes: ['PHOSPHORUS'], direction: 'low', weight: 0.3, optional: true },
          { codes: ['ALP'], direction: 'high', weight: 0.3, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Έλλειψη βιταμίνης D', 'Οστεομαλάκυνση', 'Οστεοπόρωση'],
        recommendations: ['Μέτρηση PTH', 'Χορήγηση βιταμίνης D', 'Έλεγχος ασβεστίου/φωσφόρου'],
      },

      // ======================= ΘΥΡΕΟΕΙΔΗΣ =======================
      {
        type: 'HYPOTHYROIDISM',
        label: 'Υποθυρεοειδισμός',
        description: 'Ενδείξεις υποθυρεοειδικής λειτουργίας (↑TSH, πιθανά ↓FT4/FT3).',
        criteria: [
          { codes: ['TSH'], direction: 'high', weight: 1 },
          { codes: ['FT4'], direction: 'low', weight: 1 },
          { codes: ['FT3'], direction: 'low', weight: 0.5 },
          { codes: ['TOTAL_CHOLESTEROL'], direction: 'high', weight: 0.25, optional: true },
          { codes: ['CK'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Υποθυρεοειδισμός', 'Υποκλινικός υποθυρεοειδισμός', 'Θυρεοειδίτιδα Hashimoto'],
        recommendations: ['Μέτρηση anti-TPO/anti-TG', 'Υπέρηχος θυρεοειδούς', 'Παραπομπή σε ενδοκρινολόγο'],
      },
      {
        type: 'HYPERTHYROIDISM',
        label: 'Υπερθυρεοειδισμός',
        description: 'Ενδείξεις υπερθυρεοειδικής λειτουργίας (↓TSH, πιθανά ↑FT4/FT3).',
        criteria: [
          { codes: ['TSH'], direction: 'low', weight: 1 },
          { codes: ['FT4'], direction: 'high', weight: 1 },
          { codes: ['FT3'], direction: 'high', weight: 0.5 },
          { codes: ['ALP'], direction: 'high', weight: 0.25, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Υπερθυρεοειδισμός', 'Νόσος Graves', 'Τοξικό αδένωμα', 'Θυρεοειδίτιδα'],
        recommendations: ['Μέτρηση TRAb', 'Σπινθηρογράφημα θυρεοειδούς', 'Παραπομπή σε ενδοκρινολόγο'],
      },

      // ======================= ΦΛΕΓΜΟΝΗ / ΛΟΙΜΩΞΗ =======================
      {
        type: 'INFLAMMATORY_RESPONSE',
        label: 'Συστηματική φλεγμονώδης απάντηση',
        description: 'Ενδείξεις συστηματικής φλεγμονής (↑CRP, ↑ΤΚΕ).',
        criteria: [
          { codes: ['CRP'], direction: 'high', weight: 1 },
          { codes: ['ESR'], direction: 'high', weight: 1 },
          { codes: ['WBC'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['FIBRINOGEN'], direction: 'high', weight: 0.4, optional: true },
          { codes: ['PLT'], direction: 'high', weight: 0.2, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Λοίμωξη', 'Αυτοάνοσο νόσημα', 'Κακοήθεια', 'Τραυματισμός/μετεγχειρητική φλεγμονή'],
        recommendations: ['Διερεύνηση εστίας φλεγμονής/λοίμωξης', 'Αιματολογική εκτίμηση', 'Επανέλεγχος CRP/ΤΚΕ'],
      },
      {
        type: 'ACUTE_INFECTION',
        label: 'Οξεία λοίμωξη',
        description: 'Συνδυασμός λευκοκυττάρωσης και αυξημένων φλεγμονωδών δεικτών.',
        criteria: [
          { codes: ['WBC'], direction: 'high', weight: 1 },
          { codes: ['CRP'], direction: 'high', weight: 1 },
          { codes: ['ESR'], direction: 'high', weight: 0.5 },
          { codes: ['PLT'], direction: 'high', weight: 0.2, optional: true },
          { codes: ['FIBRINOGEN'], direction: 'high', weight: 0.2, optional: true },
        ],
        threshold: 0.55,
        possibleConditions: ['Οξεία βακτηριακή λοίμωξη', 'Ιογενής λοίμωξη', 'Φλεγμονώδης εξάρση'],
        recommendations: ['Καλλιέργειες αίματος/ούρων', 'Κλινική εκτίμηση εστίας', 'Αξιολόγηση έναρξης αντιβίωσης'],
      },
      {
        type: 'ACUTE_PANCREATITIS',
        label: 'Πιθανή οξεία παγκρεατίτιδα',
        description: 'Αυξημένη λιπάση/αμυλάση με πιθανή φλεγμονώδη συμμετοχή.',
        criteria: [
          { codes: ['LIPASE'], direction: 'high', weight: 1 },
          { codes: ['AMYLASE'], direction: 'high', weight: 1 },
          { codes: ['CRP'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['WBC'], direction: 'high', weight: 0.5, optional: true },
          { codes: ['CALCIUM'], direction: 'low', weight: 0.25, optional: true },
        ],
        threshold: 0.4,
        possibleConditions: ['Οξεία παγκρεατίτιδα', 'Χολολιθιασική παγκρεατίτιδα', 'Αλκοολική παγκρεατίτιδα'],
        recommendations: ['Άμεση κλινική εκτίμηση', 'Υπέρηχος άνω κοιλίας', 'Έλεγχος τριγλυκεριδίων/ασβεστίου'],
      },
    ];
  }
}

type PatternDirection = 'high' | 'low' | 'any';

interface PatternCriterion {
  /** Κωδικοί εξετάσεων που ισοδυναμούν (π.χ. GLUCOSE / GLUCOSE_FASTING) */
  codes: string[];
  /** Αναμενόμενη κατεύθυνση απόκλισης (default 'any') */
  direction?: PatternDirection;
  /** Βάρος κριτηρίου (default 1) */
  weight?: number;
  /** Προαιρετικό κριτήριο: μετράει μόνο όταν αντιστοιχεί (θετική υποστήριξη) */
  optional?: boolean;
}

interface PatternDefinition {
  type: string;
  label?: string;
  description: string;
  criteria: PatternCriterion[];
  /** Ελάχιστη σταθμισμένη αντιστοίχιση για εμφάνιση (default 0.4) */
  threshold?: number;
  possibleConditions: string[];
  recommendations: string[];
}
