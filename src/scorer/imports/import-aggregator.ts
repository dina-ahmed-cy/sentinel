import type { ImportReport, Thresholds, Verdict } from '../../shared/contracts/transaction';
import { validateTransaction } from '../../shared/contracts/validate';
import { scoreRulesOnly } from '../domain/score';

type Summary = Pick<ImportReport, 'rows' | 'invalidRows' | 'verdicts' | 'topFlagged'>;

const TOP_N = 5;

/**
 * Turns CSV rows into one summary: counts per verdict and the highest-scoring
 * rows. It keeps only counters and a top-5 list, never the rows themselves,
 * so it adds no memory that grows with the file.
 */
export class ImportAggregator {
  private rows = 0;
  private invalidRows = 0;
  private readonly verdicts: Record<Verdict, number> = { approve: 0, review: 0, block: 0 };
  private topFlagged: ImportReport['topFlagged'] = [];

  constructor(private readonly thresholds: Thresholds) {}

  add(row: Record<string, string>): void {
    this.rows++;
    const parsed = validateTransaction({ ...row, amount: Number(row.amount) });
    if (!parsed.ok) {
      this.invalidRows++;
      return;
    }
    const result = scoreRulesOnly(parsed.value, this.thresholds);
    this.verdicts[result.verdict]++;
    if (result.verdict !== 'approve') this.considerTop(result.transactionId, result.score, result.reasons);
  }

  summary(): Summary {
    return {
      rows: this.rows,
      invalidRows: this.invalidRows,
      verdicts: { ...this.verdicts },
      topFlagged: this.topFlagged.map((t) => ({ ...t, reasons: [...t.reasons] })),
    };
  }

  private considerTop(transactionId: string, score: number, reasons: string[]): void {
    const last = this.topFlagged[this.topFlagged.length - 1];
    if (this.topFlagged.length >= TOP_N && last && score <= last.score) return;
    this.topFlagged.push({ transactionId, score, reasons });
    // Highest score first; ties keep file order (Array.prototype.sort is stable).
    this.topFlagged.sort((a, b) => b.score - a.score);
    if (this.topFlagged.length > TOP_N) this.topFlagged.length = TOP_N;
  }
}
