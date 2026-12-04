import { useEffect, type RefObject } from 'react';

// ACH-220: looping animations (the shimmer on a working label, the avatars' blink and glance) keep
// running when their element is scrolled out of view or sits in a pane that is not shown. Avatars
// animate parts of an SVG, which Chrome runs on the main thread every frame. One shared
// IntersectionObserver marks such an element data-offscreen while none of it is on screen, and
// styles.css pauses its animations there (animation-play-state). Paused, not removed: it resumes
// where it stopped, so what you see is unchanged.

let observer: IntersectionObserver | null = null;

function shared(): IntersectionObserver | null {
  if (observer || typeof IntersectionObserver === 'undefined') return observer;
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) entry.target.removeAttribute('data-offscreen');
      else entry.target.setAttribute('data-offscreen', '');
    }
  });
  return observer;
}

/** Pauses the element's looping animations while it is off screen; `active` false leaves it alone. */
export function useOffscreenPause(ref: RefObject<Element | null>, active = true): void {
  useEffect(() => {
    const el = ref.current;
    const io = active ? shared() : null;
    if (!el || !io) return;
    io.observe(el);
    return () => {
      io.unobserve(el);
      el.removeAttribute('data-offscreen');
    };
  }, [ref, active]);
}
