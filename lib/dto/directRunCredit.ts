// What one build-directly run cost, as the run-credit service answers it (Story MOTIR-8367).

/** What one call of the recording entry point did. */
export type RecordRunCreditState =
  /** The run's row was written or moved. */
  | 'recorded'
  /** The run already stood where this reading puts it. */
  | 'unchanged'
  /** The job is not a run of a directly built app; nothing was written. */
  | 'not_a_directly_built_run'
  /** The gateway's debit was not read; nothing was written and the stored figure stands. */
  | 'gateway_unavailable';

export interface RecordRunCreditResultDTO {
  /** Whole credits the run now stands at; 0 when nothing is recorded for it. */
  credits: number;
  /** Whether that figure is fixed: the run has ended and its cost was read. */
  final: boolean;
  /** Whether this call moved the row. */
  changed: boolean;
  state: RecordRunCreditState;
}
