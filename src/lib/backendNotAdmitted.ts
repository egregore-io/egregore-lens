// T-969: the backend's typed proof that a send/inject was NOT admitted.
//
// sessions/service.py raises SendNotAdmittedError before any turn or runtime
// queue entry exists; the Python bridge maps that exception TYPE to the code
// "not_admitted" on the response for the exact request id; Electron main
// returns it in the invoke envelope as `code: "NOT_ADMITTED"`; the native transport
// throws this error. Nothing here ever reads an error message.

export const NOT_ADMITTED_CODE = "NOT_ADMITTED" as const;

export class BackendNotAdmittedError extends Error {
  readonly code = NOT_ADMITTED_CODE;
  readonly label: string;

  constructor(label: string, message?: string) {
    super(message ?? "The request could not be accepted right now.");
    this.name = "BackendNotAdmittedError";
    this.label = label;
  }
}

/** Only the transport-built error counts; text never does. */
export function isBackendNotAdmittedError(error: unknown): error is BackendNotAdmittedError {
  return error instanceof BackendNotAdmittedError && error.code === NOT_ADMITTED_CODE;
}
