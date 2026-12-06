/** Anywhere Labs' monochrome `>_` terminal mark (matching Tokens Anywhere & `public/favicon.svg`). */
export function AnywhereIcon(props: React.ComponentProps<"svg">) {
  return (
    <svg viewBox="0 0 64 64" fill="none" aria-hidden="true" {...props}>
      <path
        d="M13.5 14 L28.5 28 L13.5 42"
        stroke="currentColor"
        strokeWidth="9.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="24" y="47" width="30" height="7" rx="2.5" fill="currentColor" />
    </svg>
  )
}
