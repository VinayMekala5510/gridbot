/** Header / sign-in branding: the String Metaverse logo (light-text copy in dark mode). The V emblem is only the browser tab icon. */
export function Brand({ className = "" }: { className?: string }) {
  return (
    <div className={`brand brand-logo ${className}`.trim()} aria-label="String Metaverse Ltd.">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="brand-img on-dark" src="/brand/string-metaverse-logo-dark.png" alt="String Metaverse Ltd. — A Web3.0 Enterprise" width={691} height={160} />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="brand-img on-light" src="/brand/string-metaverse-logo.png" alt="String Metaverse Ltd. — A Web3.0 Enterprise" width={691} height={160} />
    </div>
  );
}
