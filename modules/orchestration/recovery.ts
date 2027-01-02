import {
  reconcileJournal,
  type ReconciledRun,
  type WorkerJournal,
} from "../../subagents/journal";

export type { ReconciledRun };

export function recoverRuns(journal: WorkerJournal): ReconciledRun[] {
  return reconcileJournal(journal);
}
