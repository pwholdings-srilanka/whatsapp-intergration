import { MessageSquareText } from "lucide-react";
import { cn } from "@/lib/cn";

/** Our own product mark (generic icon on the accent colour), not any third-party logo. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-white", className)}>
      <MessageSquareText className="size-[18px]" strokeWidth={1.9} aria-hidden="true" />
    </span>
  );
}
