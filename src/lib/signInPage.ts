// The page of a sign-in opens in the person's own browser, never in Lens: providers
// refuse a sign-in inside another program.

/** The address of a sign-in page: https, or http on this computer for a program's own
 * page. One that carries a name or password is refused. */
export function signInUrl(raw?: string | null): string | null {
  if (!raw || raw.length > 32_768) return null;
  try {
    const url = new URL(raw);
    const here = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if ((url.protocol === "https:" || (url.protocol === "http:" && here)) && !url.username && !url.password) return url.href;
  } catch { /* A malformed answer opens nothing. */ }
  return null;
}

/** Opens a sign-in page in the person's browser. False: no browser came, or the address is no sign-in page. */
export async function openSignInPage(raw: string): Promise<boolean> {
  const url = signInUrl(raw);
  try {
    return url !== null && (await window.lensElectron?.openExternal?.(url))?.ok === true;
  } catch {
    return false;
  }
}
