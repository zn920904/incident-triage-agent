// First-response targets by tenant tier x incident impact. The acknowledgement email derives its
// "next update within ..." promise from this table, so the model never types the commitment itself.
// Mirrors firstResponseMinutes in servers/jira-mcp/src/sla.ts; keep the two in sync.

export const TIERS = ["enterprise", "professional", "starter"] as const;
export const IMPACTS = ["outage", "degraded", "minor"] as const;
export type Tier = (typeof TIERS)[number];
export type Impact = (typeof IMPACTS)[number];

export const FIRST_RESPONSE_MINUTES: Record<Tier, Record<Impact, number>> = {
  enterprise: { outage: 15, degraded: 60, minor: 240 },
  professional: { outage: 60, degraded: 240, minor: 480 },
  starter: { outage: 240, degraded: 480, minor: 1440 },
};

// 15 -> "15 minutes", 60 -> "1 hour", 1440 -> "24 hours"
export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${minutes} minutes`;
}
