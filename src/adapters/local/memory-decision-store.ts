import type { Decision, ImportReport } from '../../shared/contracts/transaction';
import type { DecisionStore } from '../../shared/ports';

/** Local stand-in for DynamoDB. Same conditional-write behaviour, kept in memory. */
export class MemoryDecisionStore implements DecisionStore {
  private readonly decisions = new Map<string, Decision>();
  private readonly imports = new Map<string, ImportReport>();

  async saveIfAbsent(decision: Decision): Promise<boolean> {
    if (this.decisions.has(decision.transactionId)) return false;
    this.decisions.set(decision.transactionId, decision);
    return true;
  }

  async getDecision(transactionId: string): Promise<Decision | undefined> {
    return this.decisions.get(transactionId);
  }

  async saveImportReport(report: ImportReport): Promise<void> {
    this.imports.set(report.importId, report);
  }

  async getImportReport(importId: string): Promise<ImportReport | undefined> {
    return this.imports.get(importId);
  }
}
