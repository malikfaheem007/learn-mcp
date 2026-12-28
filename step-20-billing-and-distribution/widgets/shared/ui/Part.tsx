import type { ReactNode } from "react";
import { Status } from "../Status";
import type { StockroomApp } from "../useStockroomApp";
import type { PartProps } from "./parts";

// The frame every part sits in: its own heading and one muted line under it,
// both optional. Keeping it in one place is what makes the parts look like
// one family when a widget, or the dashboard, puts several together.
export function PartFrame({ title, subtitle, className, children }: Omit<PartProps, "currency"> & { className?: string; children: ReactNode }) {
  return (
    <section className={className ? `sr-part ${className}` : "sr-part"}>
      {title && <h2 className="sr-part-title">{title}</h2>}
      {subtitle && <p className="sr-muted sr-part-subtitle">{subtitle}</p>}
      {children}
    </section>
  );
}

// The outside of every widget: the main heading, then connecting, waiting or
// the tool's error (Status), then the parts once there is a good result.
export function WidgetShell({ title, state, waiting, children }: { title: string; state: StockroomApp; waiting: string; children?: ReactNode }) {
  return (
    <main className="sr-widget">
      <h1 className="sr-heading">{title}</h1>
      <Status state={state} waiting={waiting} />
      {children}
    </main>
  );
}
