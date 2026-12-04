import { memo, useMemo, useRef, type CSSProperties, type ElementType } from "react";
import { useOffscreenPause } from "../offscreenPause.ts";

export interface ShimmerProps {
  children: string;
  as?: ElementType;
  className?: string;
  duration?: number;
  spread?: number;
}

function ShimmerComponent({
  children,
  as: Component = "span",
  className = "",
  duration = 2,
  spread = 2,
}: ShimmerProps) {
  // Its sweep loops; off screen it pauses (ACH-220).
  const root = useRef<HTMLElement>(null);
  useOffscreenPause(root);
  const dynamicSpread = useMemo(
    () => (children?.length ?? 0) * spread,
    [children, spread],
  );

  return (
    <Component
      ref={root}
      className={`shimmer-text relative inline-block ${className}`.trim()}
      style={
        {
          "--spread": `${dynamicSpread}px`,
          "--shimmer-duration": `${duration}s`,
        } as CSSProperties
      }
    >
      {children}
      {/* The band: a copy of the text in full colour through a moving window (styles.css, ACH-69). */}
      <span aria-hidden className="shimmer-sweep">
        <span className="shimmer-band">
          <span className="shimmer-copy">{children}</span>
        </span>
      </span>
    </Component>
  );
}

export const Shimmer = memo(ShimmerComponent);
