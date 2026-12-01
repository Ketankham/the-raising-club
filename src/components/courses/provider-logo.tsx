/** An organization's logo (or its initials when it has none). Decorative next
 *  to the org's name, so the image is hidden from screen readers. */
export function ProviderLogo({
  name,
  logoUrl,
  size = 24,
  className = "",
}: {
  name: string;
  logoUrl: string | null | undefined;
  size?: number;
  className?: string;
}) {
  const initials = name.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <span
      aria-hidden
      style={{ width: size, height: size }}
      className={`grid shrink-0 place-items-center overflow-hidden rounded-lg border border-ink/10 bg-white ${className}`}
    >
      {logoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logoUrl} alt="" className="h-full w-full object-contain p-0.5" />
      ) : (
        <span className="font-display font-bold text-ink-soft" style={{ fontSize: Math.max(9, size * 0.38) }}>
          {initials}
        </span>
      )}
    </span>
  );
}
