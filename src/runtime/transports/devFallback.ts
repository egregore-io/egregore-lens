import { isDevFallbackRuntime } from "./nativeBackend";

export async function devJsonFallback<T>(
  url: string,
  init?: RequestInit,
  env: { DEV?: boolean } = import.meta.env,
): Promise<T> {
  if (!isDevFallbackRuntime(env)) {
    throw new Error(`Dev endpoint ${url} is not available in installed builds.`);
  }
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json() as Promise<T>;
}
