// Loads Markdown documents with YAML frontmatter from the docs directory.
// Reads only .md files inside the configured root; invalid files are skipped with a warning on stderr.
// Every check runs on the resolved path, so a link with an ordinary name cannot lead to a
// hidden file, a hidden folder or a non-Markdown file. Secrets in a body are redacted as a last line.
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { DOC_TYPES, SLUG, type Doc, type DocType } from "./types.js";
import { logger } from "../runtime.js";
import { redactSecrets } from "./redact.js";

const MAX_FILES = 500; // guard against pointing DOCS_DIR at a huge tree
const MAX_BYTES = 200 * 1024; // skip unusually large files
const MAX_DEPTH = 4;
const FOLDER_TYPE: Record<string, DocType> = { runbooks: "runbook", postmortems: "postmortem", faq: "faq", faqs: "faq" };

const warn = (msg: string) => logger.warn("doc_skipped", { detail: msg });

const list = z.array(z.union([z.string(), z.number()]).transform(String)).default([]);
const Frontmatter = z.object({
  title: z.string().min(1).max(200),
  type: z.enum(DOC_TYPES).optional(),
  summary: z.string().max(600).optional(),
  services: list,
  errorCodes: list,
  tags: list,
  related: list,
  owner: z.string().max(100).optional(),
  updated: z.union([z.string(), z.date()]).transform((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v)).optional(),
});

// Splits "---\n<yaml>\n---\n<body>"; files without frontmatter are rejected
function splitFrontmatter(text: string): { yaml: string; body: string } | undefined {
  const m = text.replace(/^﻿/, "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  return m ? { yaml: m[1], body: m[2] } : undefined;
}

// First paragraph that is not a heading, with Markdown markers removed
function firstParagraph(body: string): string {
  const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith("#")) ?? "";
  return para.replace(/[*_`>#-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
}

function* walk(dir: string, root: string, depth = 0): Generator<string> {
  if (depth > MAX_DEPTH) return;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) continue; // hidden files and folders
    const full = join(dir, entry.name);
    let real: string;
    try {
      real = realpathSync(full); // resolves symlinks so they cannot escape the root
    } catch {
      continue;
    }
    if (real !== root && !real.startsWith(root + sep)) {
      warn(`skipped ${full}: resolves outside DOCS_DIR`);
      continue;
    }
    // The listed name was checked above; the target can still be hidden (.private/notes.md).
    // Only the part below the root counts, so a root that itself sits under a dot-folder still works.
    if (relative(root, real).split(sep).some((part) => part.startsWith("."))) {
      warn(`skipped ${full}: resolves to a hidden file or folder`);
      continue;
    }
    const st = statSync(real);
    if (st.isDirectory()) yield* walk(real, root, depth + 1);
    else if (st.isFile() && entry.name.endsWith(".md") && real.endsWith(".md")) yield real;
  }
}

export function loadDocs(dir: string): Doc[] {
  // Resolve the root itself first: on macOS /var is a symlink to /private/var,
  // and comparing resolved file paths with an unresolved root would reject every file
  const root = realpathSync(dir);
  const docs: Doc[] = [];
  const seen = new Set<string>();
  for (const file of walk(root, root)) {
    if (docs.length >= MAX_FILES) {
      warn(`stopped after ${MAX_FILES} files`);
      break;
    }
    const rel = relative(root, file).split(sep).join("/");
    const slug = basename(file, ".md");
    if (!SLUG.test(slug)) { warn(`skipped ${rel}: file name is not a valid slug`); continue; }
    if (seen.has(slug)) { warn(`skipped ${rel}: duplicate slug "${slug}"`); continue; }
    if (statSync(file).size > MAX_BYTES) { warn(`skipped ${rel}: larger than ${MAX_BYTES} bytes`); continue; }

    const parts = splitFrontmatter(readFileSync(file, "utf-8"));
    if (!parts) { warn(`skipped ${rel}: no YAML frontmatter`); continue; }
    let fm: z.infer<typeof Frontmatter>;
    try {
      fm = Frontmatter.parse(parseYaml(parts.yaml) ?? {});
    } catch (err) {
      warn(`skipped ${rel}: invalid frontmatter (${(err as Error).message.split("\n")[0]})`);
      continue;
    }
    const type = fm.type ?? FOLDER_TYPE[rel.split("/")[0]];
    if (!type) { warn(`skipped ${rel}: no type in frontmatter and folder does not imply one`); continue; }

    const { text: body, count: redacted } = redactSecrets(parts.body.trim());
    if (redacted > 0) logger.warn("doc_secret_redacted", { detail: `${rel}: ${redacted} value(s) that look like credentials were replaced; remove them from the source file` });

    const lower = (xs: string[]) => xs.map((x) => x.trim().toLowerCase()).filter(Boolean);
    docs.push({
      slug,
      title: fm.title.trim(),
      type,
      summary: fm.summary?.trim() || firstParagraph(parts.body),
      services: lower(fm.services),
      errorCodes: fm.errorCodes.map((c) => c.trim()).filter(Boolean),
      tags: lower(fm.tags),
      related: lower(fm.related).filter((r) => SLUG.test(r) && r !== slug),
      ...(fm.owner ? { owner: fm.owner } : {}),
      ...(fm.updated ? { updated: fm.updated } : {}),
      path: rel,
      content: body,
    });
    seen.add(slug);
  }
  return docs;
}
