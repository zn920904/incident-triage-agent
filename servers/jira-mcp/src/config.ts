// Runtime configuration, read once from environment variables.
// Live mode needs JIRA_BASE_URL, JIRA_EMAIL and JIRA_API_TOKEN; without them the server runs in mock mode.

export interface LiveConfig {
  mode: "live";
  baseUrl: string; // e.g. https://your-site.atlassian.net (no trailing slash)
  email: string; // Atlassian account email used for Basic auth
  apiToken: string; // API token from id.atlassian.com; never logged or returned
  projectKey: string; // every query and every new issue is scoped to this project
}

export interface MockConfig {
  mode: "mock";
  projectKey: string;
}

export type Config = LiveConfig | MockConfig;

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/; // Jira project keys: uppercase, 2-10 chars
// Jira Cloud sites, plus a loopback address so the HTTP client can be tested against a local fake
const BASE_URL_RE = /^(https:\/\/[a-z0-9-]+\.atlassian\.net|http:\/\/127\.0\.0\.1:\d+)$/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const projectKey = (env.JIRA_PROJECT_KEY ?? "INC").trim().toUpperCase();
  if (!PROJECT_KEY_RE.test(projectKey)) {
    throw new Error(`JIRA_PROJECT_KEY "${projectKey}" is not a valid Jira project key.`);
  }

  const baseUrl = env.JIRA_BASE_URL?.trim().replace(/\/+$/, "");
  const email = env.JIRA_EMAIL?.trim();
  const apiToken = env.JIRA_API_TOKEN?.trim();

  if (!baseUrl && !email && !apiToken) return { mode: "mock", projectKey }; // nothing set: mock mode

  const missing = [!baseUrl && "JIRA_BASE_URL", !email && "JIRA_EMAIL", !apiToken && "JIRA_API_TOKEN"].filter(Boolean);
  if (missing.length) {
    // half-configured is almost always a mistake, so fail loudly instead of silently falling back to mock
    throw new Error(`Incomplete Jira config: missing ${missing.join(", ")}. Set all three for live mode, or none for mock mode.`);
  }
  if (!BASE_URL_RE.test(baseUrl!)) {
    throw new Error(`JIRA_BASE_URL must look like https://your-site.atlassian.net (got "${baseUrl}").`);
  }
  return { mode: "live", baseUrl: baseUrl!, email: email!, apiToken: apiToken!, projectKey };
}
