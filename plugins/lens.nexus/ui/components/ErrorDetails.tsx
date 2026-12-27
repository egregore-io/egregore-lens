/** Collapsible technical details disclosure for plain-language error banners and forms. */
export function ErrorDetails({ detail }: { detail: string | null | undefined }) {
  if (!detail) return null;
  return (
    <details className="nx-banner-details">
      <summary>Details</summary>
      <pre className="nx-banner-details-text">{detail}</pre>
    </details>
  );
}
