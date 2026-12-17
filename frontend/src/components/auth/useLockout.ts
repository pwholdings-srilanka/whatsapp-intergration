"use client";

import { useEffect, useState } from "react";

/** Live countdown for a lockout. Returns seconds left and a setter (seconds). */
export function useLockout() {
  const [until, setUntil] = useState<number | null>(null);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!until) return;
    const tick = () => {
      const s = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setLeft(s);
      if (s === 0) setUntil(null);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [until]);
  return { secondsLeft: left, lockFor: (seconds: number) => setUntil(Date.now() + seconds * 1000) };
}
