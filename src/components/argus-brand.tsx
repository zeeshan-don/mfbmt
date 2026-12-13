export function ArgusBrand({ compact = false }: { compact?: boolean }) {
  return (
    <span className="argus-brand">
      <span className="argus-brand-mark" aria-hidden><i /></span>
      {compact ? <span className="sr-only">Argus</span> : <span className="argus-wordmark">Argus<span>.</span></span>}
    </span>
  );
}
