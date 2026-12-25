export interface StatusDotProps {
  variant?: "live" | "active" | "pending" | "warn" | "danger";
}

export function StatusDot({ variant = "live" }: StatusDotProps) {
  return <span className={`status-dot ${variant}`} aria-hidden="true" />;
}
