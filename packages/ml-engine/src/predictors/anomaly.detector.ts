import { LabResult, SeverityLevel, TestCategory } from '@medilab/core';
import { AnomalyResult } from '../models/types';

/**
 * Anomaly Detector - Εντοπίζει ασυνήθιστα/απρόσμενα αποτελέσματα.
 *
 * Χρησιμοποιεί στατιστικές μεθόδους (z-score, IQR) για τον εντοπισμό
 * αποτελεσμάτων που αποκλίνουν σημαντικά από το αναμενόμενο.
 */
export class AnomalyDetector {
  private zScoreThreshold: number = 2.0; // 2 standard deviations
  /** Το εύρος αναφοράς αντιστοιχεί σε ±2 SD (95% διάστημα) → SD ≈ span/4 */
  private referenceRangeZThreshold: number = 2.5;

  /**
   * Εντοπισμός anomalies σε ένα σύνολο αποτελεσμάτων
   * @param results Τρέχοντα αποτελέσματα
   * @param historicalResults Ιστορικά αποτελέσματα ανά test code (για z-score διαχρονικά)
   */
  detectAnomalies(
    results: LabResult[],
    historicalResults: Record<string, LabResult[]> = {}
  ): AnomalyResult[] {
    const anomalies: AnomalyResult[] = [];

    // Group by category for contextual analysis
    const byCategory = this.groupByCategory(results);

    for (const categoryResults of Object.values(byCategory)) {
      for (const result of categoryResults) {
        if (!Number.isFinite(result.value)) continue;
        const anomaly = this.evaluateAnomaly(result, categoryResults, historicalResults);
        if (anomaly) {
          anomalies.push(anomaly);
        }
      }
    }

    return anomalies;
  }

  /**
   * Εντοπισμός outlier με IQR method
   */
  detectOutliersIQR(results: LabResult[]): LabResult[] {
    if (results.length < 4) return [];

    const values = results.map(r => r.value).sort((a, b) => a - b);
    const q1Index = Math.floor(values.length * 0.25);
    const q3Index = Math.floor(values.length * 0.75);
    const q1 = values[q1Index];
    const q3 = values[q3Index];
    const iqr = q3 - q1;
    const lowerBound = q1 - 1.5 * iqr;
    const upperBound = q3 + 1.5 * iqr;

    return results.filter(r => r.value < lowerBound || r.value > upperBound);
  }

  /**
   * Υπολογισμός z-score για μια τιμή σε ένα σύνολο
   */
  calculateZScore(value: number, values: number[]): number {
    if (values.length < 2) return 0;

    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    const stdDev = Math.sqrt(variance);

    if (stdDev === 0) return 0;
    return (value - mean) / stdDev;
  }

  private evaluateAnomaly(
    result: LabResult,
    contextResults: LabResult[],
    historicalResults: Record<string, LabResult[]>
  ): AnomalyResult | null {
    const value = result.value;
    const valueStr = `${value}${result.unit ? ` ${result.unit}` : ''}`;

    // 1) Διαχρονικό z-score έναντι ιστορικού (αν υπάρχει επαρκές δείγμα)
    const history = this.getHistoricalValues(result.test.code, historicalResults);
    if (history.length >= 3) {
      const z = Math.abs(this.calculateZScore(value, history));
      if (z >= this.zScoreThreshold) {
        const mean = this.mean(history);
        const sd = this.calculateStdDev(history);
        return {
          testCode: result.test.code,
          testName: result.test.name,
          value,
          expectedRange: {
            low: +(mean - this.zScoreThreshold * sd).toFixed(2),
            high: +(mean + this.zScoreThreshold * sd).toFixed(2),
          },
          deviationPercent: this.deviationPercent(value, mean),
          severity: result.severity !== SeverityLevel.NORMAL ? result.severity : SeverityLevel.ABNORMAL,
          method: 'z-score',
          score: +z.toFixed(2),
          explanation: `Η τιμή της ${result.test.name} (${valueStr}) αποκλίνει σημαντικά από το ιστορικό (z-score: ${z.toFixed(2)}).`,
        };
      }
    }

    // 2) Απόκλιση από το εύρος αναφοράς (SD ≈ (high - low) / 4)
    const range = result.referenceRange;
    if (range && Number.isFinite(range.low) && Number.isFinite(range.high) && range.high > range.low) {
      const mean = (range.low + range.high) / 2;
      const sd = (range.high - range.low) / 4;
      const z = sd > 0 ? Math.abs((value - mean) / sd) : 0;
      if (z >= this.referenceRangeZThreshold) {
        return {
          testCode: result.test.code,
          testName: result.test.name,
          value,
          expectedRange: { low: range.low, high: range.high },
          deviationPercent: this.deviationPercent(value, mean),
          severity: result.severity !== SeverityLevel.NORMAL ? result.severity : SeverityLevel.ABNORMAL,
          method: 'reference-range',
          score: +z.toFixed(2),
          explanation: `Η τιμή της ${result.test.name} (${valueStr}) αποκλίνει σημαντικά από το εύρος αναφοράς (${range.low}–${range.high}) — στατιστική απόκλιση z: ${z.toFixed(2)}.`,
        };
      }
    }

    // 3) z-score / IQR σε ομάδα εξετάσεων ίδιας κατηγορίας
    const contextValues = contextResults
      .map(r => r.value)
      .filter(v => Number.isFinite(v));
    if (contextValues.length >= 5) {
      const z = Math.abs(this.calculateZScore(value, contextValues));
      if (z >= this.zScoreThreshold) {
        const mean = this.mean(contextValues);
        const sd = this.calculateStdDev(contextValues);
        return {
          testCode: result.test.code,
          testName: result.test.name,
          value,
          expectedRange: {
            low: +(mean - this.zScoreThreshold * sd).toFixed(2),
            high: +(mean + this.zScoreThreshold * sd).toFixed(2),
          },
          deviationPercent: this.deviationPercent(value, mean),
          severity: result.severity !== SeverityLevel.NORMAL ? result.severity : SeverityLevel.ABNORMAL,
          method: 'z-score',
          score: +z.toFixed(2),
          explanation: `Η τιμή της ${result.test.name} (${valueStr}) αποκλίνει σημαντικά (z-score: ${z.toFixed(2)}) από το αναμενόμενο εύρος για την κατηγορία.`,
        };
      }
    }

    if (contextValues.length >= 4 && result.severity !== SeverityLevel.NORMAL) {
      const iqrStats = this.calculateIQR(contextValues);
      if (iqrStats.iqr > 0) {
        const distance =
          value < iqrStats.q1
            ? (iqrStats.q1 - value) / iqrStats.iqr
            : value > iqrStats.q3
              ? (value - iqrStats.q3) / iqrStats.iqr
              : 0;
        if (distance > 1.5) {
          return {
            testCode: result.test.code,
            testName: result.test.name,
            value,
            expectedRange: {
              low: iqrStats.q1 - 1.5 * iqrStats.iqr,
              high: iqrStats.q3 + 1.5 * iqrStats.iqr,
            },
            deviationPercent: this.deviationPercent(value, this.mean(contextValues)),
            severity: result.severity,
            method: 'iqr',
            score: +distance.toFixed(2),
            explanation: `Η τιμή της ${result.test.name} (${valueStr}) είναι στατιστικά ακραία (IQR: ${distance.toFixed(2)}× πάνω από τα όρια).`,
          };
        }
      }
    }

    return null;
  }

  private getHistoricalValues(
    testCode: string,
    historicalResults: Record<string, LabResult[]>
  ): number[] {
    const target = testCode.toUpperCase();
    const key = Object.keys(historicalResults).find(k => k.toUpperCase() === target);
    if (!key) return [];
    return (historicalResults[key] || [])
      .map(r => r.value)
      .filter(v => Number.isFinite(v));
  }

  private mean(values: number[]): number {
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  }

  private deviationPercent(value: number, mean: number): number {
    if (!mean) return 0;
    return +Math.abs(((value - mean) / mean) * 100).toFixed(1);
  }

  private calculateIQR(values: number[]): { q1: number; q3: number; iqr: number } {
    const sorted = [...values].sort((a, b) => a - b);
    const q1 = sorted[Math.floor(sorted.length * 0.25)];
    const q3 = sorted[Math.floor(sorted.length * 0.75)];
    return { q1, q3, iqr: q3 - q1 };
  }

  private calculateStdDev(values: number[]): number {
    if (values.length < 2) return 0;
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
  }

  private groupByCategory(results: LabResult[]): Record<string, LabResult[]> {
    const groups: Record<string, LabResult[]> = {};
    for (const result of results) {
      const cat = result.test.category;
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(result);
    }
    return groups;
  }
}
