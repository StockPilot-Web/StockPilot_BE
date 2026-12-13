export type PriceAnomalySeverity = 'WARNING' | 'CRITICAL';

export interface PriceAnomalyInput {
  costPrice: number;
  sellingPrice: number;
  maxCostMarkupPct: number;
}

export interface PriceAnomalyResult {
  isAnomaly: boolean;
  severity: PriceAnomalySeverity | null;
  markupPct: number | null;
  thresholdPrice: number | null;
}

/** Alert-only check: cost price cannot determine the optimal retail price by itself. */
export function evaluatePriceAnomaly(input: PriceAnomalyInput): PriceAnomalyResult {
  const { costPrice, sellingPrice, maxCostMarkupPct } = input;
  const markupPct = costPrice > 0 ? ((sellingPrice - costPrice) / costPrice) * 100 : null;

  if (costPrice <= 0 || sellingPrice <= costPrice || maxCostMarkupPct < 0) {
    return { isAnomaly: false, severity: null, markupPct, thresholdPrice: null };
  }

  const thresholdPrice = costPrice * (1 + maxCostMarkupPct / 100);
  if (sellingPrice <= thresholdPrice) {
    return { isAnomaly: false, severity: null, markupPct, thresholdPrice };
  }

  const severity: PriceAnomalySeverity = sellingPrice > thresholdPrice * 10 ? 'CRITICAL' : 'WARNING';
  return { isAnomaly: true, severity, markupPct, thresholdPrice };
}
