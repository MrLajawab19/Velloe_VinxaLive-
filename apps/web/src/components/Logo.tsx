export interface LogoProps {
  size?: "sm" | "md" | "lg";
  showWordmark?: boolean;
}

const SIZE_MAP = {
  sm: { box: "h-7 w-7", text: "text-base" },
  md: { box: "h-8 w-8", text: "text-lg" },
  lg: { box: "h-10 w-10", text: "text-2xl" },
} as const;

export function Logo({ size = "md", showWordmark = true }: LogoProps) {
  const dims = SIZE_MAP[size];

  return (
    <span className="inline-flex items-center gap-2.5">
      <svg viewBox="0 0 36 36" aria-hidden="true" className={`${dims.box} shrink-0`} fill="none">
        <rect width="36" height="36" rx="10" fill="#0F172A" />
        <rect x="8" y="14" width="3.5" height="8" rx="1.75" fill="#94A3B8" />
        <rect x="13.5" y="9" width="3.5" height="18" rx="1.75" fill="#F8FAFC" />
        <rect x="19" y="12" width="3.5" height="12" rx="1.75" fill="#CBD5E1" />
        <circle cx="27" cy="12" r="3.5" fill="#EF4444" />
        <rect x="25.25" y="18" width="3.5" height="9" rx="1.75" fill="#94A3B8" />
      </svg>
      {showWordmark && (
        <span className={`font-semibold tracking-tight text-slate-900 ${dims.text}`}>
          Vinxa Live
        </span>
      )}
    </span>
  );
}
