/**
 * "Retrying will not help": a corrupt file, a scanned PDF, a document over the limits. The message is written
 * for the administrator and is shown in the UI, so it must never contain internals, secrets or stack traces.
 */
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

/** The document was deleted/replaced while we were working: silently stop, nothing is wrong. */
export class StaleJobError extends Error {
  constructor() {
    super("stale job");
    this.name = "StaleJobError";
  }
}
