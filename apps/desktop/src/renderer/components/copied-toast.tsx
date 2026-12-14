import { Link } from "lucide-react";
import { useEffect, useState } from "react";

const SHOWN_MS = 1600;

/**
 * "Link copied": the quiet confirmation a keyboard copy gets (Cmd+Shift+C),
 * since nothing on screen moved. Each new copy (`count` grows) shows it again
 * and restarts its time; it pops out the way it came before it unmounts.
 */
export function CopiedToast({
  count,
  label,
}: {
  count: number;
  label: string;
}) {
  const [phase, setPhase] = useState<"hidden" | "shown" | "leaving">("hidden");

  useEffect(() => {
    if (count === 0) return;
    setPhase("shown");
    const timer = window.setTimeout(() => setPhase("leaving"), SHOWN_MS);
    return () => window.clearTimeout(timer);
  }, [count]);

  if (phase === "hidden") return null;
  return (
    <div
      role="status"
      data-copied-toast
      onAnimationEnd={() => {
        if (phase === "leaving") setPhase("hidden");
      }}
      className={`pointer-events-none fixed bottom-6 left-1/2 z-[250] flex h-8 -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-bg-overlay px-3.5 text-xs text-fg shadow-lg ${
        phase === "leaving" ? "animate-pop-out" : "animate-pop-in"
      }`}
    >
      <Link aria-hidden="true" className="size-3.5 text-fg-muted" />
      {label}
    </div>
  );
}
