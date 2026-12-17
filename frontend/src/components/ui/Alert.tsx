import { CircleAlert, Info, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

const styles = {
  info: { box: "border-info/25 bg-info-bg text-info", Icon: Info },
  warn: { box: "border-warn/25 bg-warn-bg text-warn", Icon: TriangleAlert },
  bad: { box: "border-bad/25 bg-bad-bg text-bad", Icon: CircleAlert },
};

export function Alert({
  tone = "info",
  children,
  action,
  className,
}: {
  tone?: keyof typeof styles;
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const { box, Icon } = styles[tone];
  return (
    <div role="status" className={cn("flex items-start gap-3 rounded border px-4 py-3 text-sm", box, className)}>
      <Icon className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} aria-hidden="true" />
      <div className="flex-1 text-text-2">{children}</div>
      {action}
    </div>
  );
}
