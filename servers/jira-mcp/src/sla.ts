// SLA policy: bug priority comes from tenant tier x incident impact. Exposed as the
// jira://sla-policy resource and the get_sla_targets tool, and used by create_bug when
// no explicit priority is given.

import type { Priority } from "./jira/types.js";

export const TIERS = ["enterprise", "professional", "starter"] as const;
export const IMPACTS = ["outage", "degraded", "minor"] as const;
export type Tier = (typeof TIERS)[number];
export type Impact = (typeof IMPACTS)[number];

interface Rule { priority: Priority; firstResponseMinutes: number; resolutionHours: number }

export const SLA_POLICY: Record<Tier, Record<Impact, Rule>> = {
  enterprise: {
    outage: { priority: "Highest", firstResponseMinutes: 15, resolutionHours: 4 },
    degraded: { priority: "High", firstResponseMinutes: 60, resolutionHours: 24 },
    minor: { priority: "Medium", firstResponseMinutes: 240, resolutionHours: 72 },
  },
  professional: {
    outage: { priority: "High", firstResponseMinutes: 60, resolutionHours: 8 },
    degraded: { priority: "Medium", firstResponseMinutes: 240, resolutionHours: 48 },
    minor: { priority: "Low", firstResponseMinutes: 480, resolutionHours: 120 },
  },
  starter: {
    outage: { priority: "Medium", firstResponseMinutes: 240, resolutionHours: 24 },
    degraded: { priority: "Low", firstResponseMinutes: 480, resolutionHours: 72 },
    minor: { priority: "Lowest", firstResponseMinutes: 1440, resolutionHours: 168 },
  },
};

export const IMPACT_DEFINITIONS: Record<Impact, string> = {
  outage: "Core function unavailable for the tenant (e.g. all webhooks or logins failing)",
  degraded: "Partial failure or elevated error rate; a workaround may exist",
  minor: "Cosmetic issue or a single user affected",
};

export function priorityFor(tier: Tier, impact: Impact): Rule {
  return SLA_POLICY[tier][impact];
}

// Resolution target per priority for queue health: the shortest resolutionHours any rule gives that priority.
// Jira issues carry a priority but not the tier x impact pair behind it, so the strictest matching target is used.
export const PRIORITY_TARGET_HOURS: Record<Priority, number> = (() => {
  const out = {} as Record<Priority, number>;
  for (const tier of TIERS) for (const impact of IMPACTS) {
    const { priority, resolutionHours } = SLA_POLICY[tier][impact];
    out[priority] = Math.min(out[priority] ?? Infinity, resolutionHours);
  }
  return out;
})();
