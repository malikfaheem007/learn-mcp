import type { ReactNode } from "react";
import { PartFrame } from "./Part";
import type { PartProps } from "./parts";

// FormPanel: a form the user fills in and sends themselves. While it is
// sending, every field and the button are disabled (a <fieldset disabled>),
// so a write that isn't idempotent can't be sent twice by a double press.
// The server's error is shown above the button, as it was written for the
// user. What the form sends, and to which tool, is the widget's business.
export interface FormPanelProps extends Omit<PartProps, "currency"> {
  onSubmit: () => void;
  sending: boolean;
  // False until the widget is connected to the host: nothing can be sent.
  canSend: boolean;
  submitLabel: string;
  sendingLabel: string;
  problem?: string | null;
  children: ReactNode;
}

export function FormPanel({ title, subtitle, onSubmit, sending, canSend, submitLabel, sendingLabel, problem, children }: FormPanelProps) {
  return (
    <PartFrame title={title} subtitle={subtitle}>
      <form
        className="sr-form"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <fieldset disabled={sending} className="sr-fieldset">
          {children}
          {problem && (
            <p className="sr-error" role="alert">
              {problem}
            </p>
          )}
          <button type="submit" className="sr-button sr-button-primary" disabled={sending || !canSend}>
            {sending ? sendingLabel : submitLabel}
          </button>
        </fieldset>
      </form>
    </PartFrame>
  );
}

// One labelled field. `narrow` for a short value (a date, a quantity).
export function Field({ label, narrow, children }: { label: string; narrow?: boolean; children: ReactNode }) {
  return (
    <label className={narrow ? "sr-field sr-field-narrow" : "sr-field"}>
      <span>{label}</span>
      {children}
    </label>
  );
}

// A row of fields that wraps on a narrow phone.
export function FieldRow({ children }: { children: ReactNode }) {
  return <div className="sr-field-row">{children}</div>;
}
