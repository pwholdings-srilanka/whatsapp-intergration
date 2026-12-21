interface SendJobBase {
  companyId: string;
  batchId: string;
  /** The message text with {placeholders}; filled in with the document's values at send time. */
  body: string;
  /** Zoho invoice PDF template to set before downloading; null = the one already on the invoice. */
  zohoTemplateId: string | null;
  /** 1 for the first try. */
  attempt: number;
  /**
   * Send to the number typed for this one send instead of the saved one. Only a flag: the number
   * itself is held in memory (services/typedNumbers.ts), because job data is saved in the database.
   */
  typedNumber?: true;
  /** How many extra files (send_files of this batch) go after the document's PDF. */
  files?: number;
}

/**
 * One invoice or other document to send on WhatsApp (data of a `wa.send` job). Jobs without a
 * kind are invoices (the shape before Phase 11).
 */
export type SendJob = (SendJobBase & { kind?: "invoice"; invoiceId: string }) | (SendJobBase & { kind: "document"; documentId: string });

/**
 * Data of a `wa.broadcast` job: "send this company's next broadcast message, or work out when".
 * One at a time per company (the job reschedules itself), so all pacing is decided in one place.
 */
export interface BroadcastJob {
  companyId: string;
}

/** Enqueues background jobs: pg-boss in production, fakes in tests. */
export interface JobQueue {
  /** Returns the job id, or null when a sync for this organization (zoho_orgs.id) is already queued/running. */
  enqueueSync(orgId: string): Promise<string | null>;
  /** Queues one send to start at `startAfter`. Returns the job id. */
  enqueueSend(job: SendJob, startAfter: Date): Promise<string | null>;
  /**
   * Queues the company's broadcast step at `startAfter`. At most one waits per company: when one
   * is already waiting, nothing is added (it will pick up any new broadcast). Returns the job id or null.
   */
  enqueueBroadcast(job: BroadcastJob, startAfter: Date): Promise<string | null>;
  /** Cancels send jobs that haven't started (Undo). Unknown or finished ids are ignored. */
  cancelSends(jobIds: string[]): Promise<void>;
  /** For /api/health: "up" when the queue is running, "down" when it isn't, "inline" in tests/dev. */
  health?(): "up" | "down" | "inline";
}
