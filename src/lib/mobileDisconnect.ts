/** Only the transport creates this error. The global connection bar owns its notification. */
export class MobileDisconnect extends Error {
  readonly code = "LENS_DISCONNECTED";
  constructor(sent = false) {
    super(sent ? "Lens disconnected. The outcome of this request is unknown." : "Lens disconnected.");
  }
}
