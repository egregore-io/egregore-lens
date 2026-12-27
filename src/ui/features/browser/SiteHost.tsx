/** The host and port of an address: whose page it is, whatever the page calls itself. */
export const hostOf = (url: string) => new URL(url).host;

/** Cut at its beginning when it is long: the end says whose it is. The port goes before that. */
export function SiteHost({ url }: { url: string }) {
  const { hostname, port } = new URL(url);
  return <b className="site-host"><bdi><bdi dir="ltr">{hostname}</bdi></bdi>{port ? <i>:{port}</i> : null}</b>;
}
