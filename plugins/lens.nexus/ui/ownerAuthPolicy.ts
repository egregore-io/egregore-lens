/**
 * Easy-to-flip owner authentication & relay policies (T-1108 Part B Wave 3).
 * Changing any of these requires editing only this file.
 */

/** Primary passkey creation flow offered first (`"qr"` = phone QR first, `"machine"` = security key / OS prompt first). */
export const FIRST_PASSKEY_DEFAULT: "qr" | "machine" = "qr";

/** Whether one owner can enroll multiple passkeys (phone, security key, browser). */
export const MULTI_PASSKEY_OWNER = true;

/** Whether clicking "Pair a device" before sign-up prompts the one-time owner passkey step first. */
export const REQUIRE_SIGNUP_BEFORE_PAIRING = true;

/** Default scope sent when revoking an owner passkey from the Owner section. */
export const DEFAULT_REVOKE_SCOPE: "everywhere" | "local" = "everywhere";

/** Opt-in Egregore relay URL (never prefilled or enabled by default). */
export const OPT_IN_EGREGORE_RELAY_URL = "https://node.egregorelabs.io";

/** Exact consent wording required before enabling Egregore's relay. */
export const RELAY_CONSENT_WORDING =
  "Traffic passes through our relay encrypted. We don't store your data, we only count traffic.";
export const RELAY_CONSENT_DETAIL =
  "Totals only, like request counts. No IPs, no content.";

/** Purely-local privacy line displayed on every sign-up / passkey prompt step. */
export const SIGNUP_LOCAL_ONLY_LINE =
  "Stays on your machines. Nothing is sent to Egregore's servers.";
export const SIGNUP_LOCAL_ONLY_DETAIL =
  "Your passkey and identity are kept by your own Gateways and copied only between machines you own, encrypted end to end. There is no Egregore account.";
