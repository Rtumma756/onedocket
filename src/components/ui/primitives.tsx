// SecurCase UI primitives — shadcn/ui-style, built on the design-system
// tokens (DESIGN-SYSTEM.md §9). One button, one input, one card, one
// table, one pill, one modal, one drawer, one toast. Every component
// exists in default / hover / focus / disabled / loading / error / empty
// states; focus is always visible; status is never colour alone.
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { cn } from "../../lib/utils";

// Avatar lives in ./avatar.tsx (client component — it needs onError
// state for the no-blank-circle fallback). Re-exported here so existing
// `from "@/components/ui/primitives"` imports keep working.
export { Avatar } from "./avatar";

type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

export function Button({
  variant = "primary",
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return (
    <button
      className={cn(
        "inline-flex h-10 min-h-[44px] items-center justify-center gap-2 rounded-full px-5 text-[15px] font-semibold transition-colors",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "max-[599px]:min-h-[48px]",
        variant === "primary" && "bg-[#1d4ed8] text-white hover:bg-[#1e40af]",
        variant === "secondary" && "border border-[#d9dee6] bg-white text-[#1a2233] hover:bg-[#f2f4f7]",
        variant === "danger" && "bg-[#b42318] text-white hover:bg-[#912018]",
        variant === "ghost" && "bg-transparent text-[#1d4ed8] hover:bg-[#eef1f6]",
        className,
      )}
      {...props}
    />
  );
}

export function Input({ className, ...props }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        "h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px] text-[#1a2233]",
        "placeholder:text-[#8a94a6] focus:border-[#1d4ed8] focus:outline-none",
        "disabled:bg-[#f2f4f7] disabled:text-[#8a94a6]",
        className,
      )}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 py-2 text-[15px] text-[#1a2233]",
        "placeholder:text-[#8a94a6] focus:border-[#1d4ed8] focus:outline-none",
        className,
      )}
      {...props}
    />
  );
}

export function Field({
  label,
  hint,
  error,
  children,
  htmlFor,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className="mb-4">
      <label htmlFor={htmlFor} className="mb-1 block text-[15px] font-semibold text-[#1a2233]">
        {label}
      </label>
      {children}
      {hint && !error && <p className="mt-1 text-[13px] text-[#5b6577]">{hint}</p>}
      {error && (
        <p className="mt-1 text-[13px] font-medium text-[#b42318]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn("rounded-[12px] border border-[#d9dee6] bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,.06),0_1px_3px_rgba(16,24,40,.08)] sm:p-6", className)}>
      {children}
    </div>
  );
}

export function StatCard({
  figure,
  caption,
  action,
}: {
  figure: string;
  caption: string;
  action?: ReactNode;
}) {
  return (
    <Card>
      <div className="text-[28px] font-bold leading-[1.1] text-[#1a2233]">{figure}</div>
      <div className="mt-1 text-[13px] text-[#5b6577]">{caption}</div>
      {action && <div className="mt-2 text-[15px]">{action}</div>}
    </Card>
  );
}

type PillTone = "green" | "amber" | "red" | "info" | "teal";

// Status pill — ALWAYS carries a text label, never colour alone.
export function Pill({ tone, children }: { tone: PillTone; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-[12px] font-medium",
        tone === "green" && "bg-[#e6f4ec] text-[#177245]",
        tone === "amber" && "bg-[#fdf3d7] text-[#8a5a00]",
        tone === "red" && "bg-[#fdecea] text-[#b42318]",
        tone === "info" && "bg-[#eef1f6] text-[#3d4b63]",
        tone === "teal" && "bg-[#e6f4f1] text-[#0f766e]",
      )}
    >
      {children}
    </span>
  );
}

export function EmptyState({ title, body, action }: { title: string; body: string; action?: ReactNode }) {  return (
    <div className="rounded-[8px] border border-dashed border-[#d9dee6] bg-white px-6 py-8 text-center">
      <h3 className="text-[15px] font-semibold">{title}</h3>
      <p className="mx-auto mt-1 max-w-md text-[13px] text-[#5b6577]">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Callout({
  tone = "info",
  children,
}: {
  tone?: "info" | "amber" | "green";
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-[8px] border px-4 py-3 text-[15px]",
        tone === "info" && "border-[#d9dee6] bg-[#eef1f6] text-[#1a2233]",
        tone === "amber" && "border-[#f0dfae] bg-[#fdf3d7] text-[#8a5a00]",
        tone === "green" && "border-[#a7d8b5] bg-[#e6f4ec] text-[#177245]",
      )}
    >
      {children}
    </div>
  );
}

// SecurCase screen template — one page header everywhere (W1/W3 pattern):
// eyebrow, H1, plain-language subtitle, actions on the right. Every
// internal and portal page renders its header through this component so
// the header/sidebar/card/button system stays identical across screens.
export function PageHeader({
  eyebrow,
  title,
  subtitle,
  actions,
}: {
  eyebrow?: string;
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        {eyebrow && (
          <p className="text-[12px] font-bold uppercase tracking-[0.08em] text-[#1d4ed8]">{eyebrow}</p>
        )}
        <h1 className="mt-1">{title}</h1>
        {subtitle && <p className="mt-1 max-w-[640px] text-[15px] text-[#5b6577]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-3">{actions}</div>}
    </div>
  );
}
