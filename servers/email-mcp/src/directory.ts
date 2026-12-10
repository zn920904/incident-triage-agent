// Tenants and their allowed recipients. An email can only go to a contact listed for the same tenant
// as the incident, so a tenant-a incident can never be mailed to tenant-b by mistake.
import { readFileSync } from "node:fs";
import { TIERS, type Tier } from "./sla.js";

export interface Contact { email: string; name: string; role?: string }
export interface Tenant { id: string; name: string; tier: Tier; contacts: Contact[] }

export class DirectoryError extends Error {}

export class Directory {
  private tenants = new Map<string, Tenant>();

  constructor(tenantsFile: string, contactsFile: string) {
    const tenants = JSON.parse(readFileSync(tenantsFile, "utf8")) as { id: string; name: string; tier: string }[];
    const contacts = JSON.parse(readFileSync(contactsFile, "utf8")) as Record<string, Contact[]>;
    for (const t of tenants) {
      if (!(TIERS as readonly string[]).includes(t.tier)) throw new Error(`tenant ${t.id} has unknown tier ${t.tier}`);
      this.tenants.set(t.id, { id: t.id, name: t.name, tier: t.tier as Tier, contacts: contacts[t.id] ?? [] });
    }
  }

  tenant(id: string): Tenant {
    const t = this.tenants.get(id.trim().toLowerCase());
    if (!t) throw new DirectoryError(`Unknown tenant ${id}. Known tenants: ${[...this.tenants.keys()].join(", ")}`);
    return t;
  }

  // Case-insensitive match against the tenant's contact list
  recipient(tenantId: string, email: string): Contact {
    const t = this.tenant(tenantId);
    const c = t.contacts.find((x) => x.email.toLowerCase() === email.trim().toLowerCase());
    if (!c) {
      const known = t.contacts.map((x) => `${x.email} (${x.name})`).join(", ") || "none";
      throw new DirectoryError(`Recipient is not a listed contact of ${t.id}. Emails can only go to that tenant's contacts: ${known}`);
    }
    return c;
  }

  // Contacts of one tenant, for list_contacts
  contacts(tenantId: string): { tenantId: string; tier: Tier; contacts: Contact[] } {
    const t = this.tenant(tenantId);
    return { tenantId: t.id, tier: t.tier, contacts: t.contacts };
  }

  get size() {
    const all = [...this.tenants.values()];
    return { tenants: all.length, contacts: all.reduce((n, t) => n + t.contacts.length, 0) };
  }
}
