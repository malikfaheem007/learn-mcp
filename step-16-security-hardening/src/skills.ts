import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { SKILL_FILES } from "../skills/dist/skills";
import { forTenant } from "./db";
import { hasContent, PLAYBOOK_SKILL, readPlaybook, renderPlaybookSkill } from "./playbook";
import type { TenantContext } from "./tenant";
import { logFailure } from "./tool-result";

// Stockroom's skills (Skills over MCP, step 10): packaged know-how that
// teaches the model how to do a job with this server's tools, such as the
// monthly sales review. Each shared skill is a folder in skills/, versioned
// in git next to the tools it uses, and packed into skills/dist/skills.ts by
// `npm run build:skills`. One skill, company-playbook, is built per company
// from its playbook in Neon (src/playbook.ts).
//
// What the SDK's SkillsExtension does for us: it declares the
// io.modelcontextprotocol/skills extension, answers skills/list and
// skills/get, and serves the skill files through resources/read under
// skill://. skillEntry() builds each entry: the frontmatter from SKILL.md,
// and every file's size and sha256 digest. A client checks each file it
// reads against those digests, and its approval of a skill is bound to them,
// so changing any file makes it ask the user again. There is no version
// field: the digests are the version.
//
// What we still decide:
// - Which skills each caller sees. The source below is built for one request
//   with that caller's tenant context (src/index.ts builds the server per
//   request), so the company-playbook skill can only ever be the caller's
//   own company's: it is read with forTenant, from the verified token's
//   company, and no skills method takes a company from its input. Every
//   company gets the same URI for it, skill://stockroom/company-playbook/
//   SKILL.md, so the URI says nothing about whose it is.
// - The cache scope. Everything is "private" with no lifetime: the skill
//   list and the playbook differ by company, so they must never sit in a
//   shared cache. The hint is one per extension and a server takes only one
//   skills extension, so the shared skill is private too; it costs little,
//   and nothing can leak.
// - What appears in resources/list: nothing. Skills are found through
//   skills/list; resources/list stays the widgets (as before).

export const SKILL_BASE_URI = "skill://";
// The first segment of every skill's URI, so ours never collide with another
// server's skill of the same name: skill://stockroom/<name>/SKILL.md.
export const SKILL_PREFIX = "stockroom";
export const PLAYBOOK_URI = `${SKILL_BASE_URI}${SKILL_PREFIX}/${PLAYBOOK_SKILL}/SKILL.md`;

const CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

interface BuiltSkill {
  entry: Skill;
  files: Readonly<Record<string, string>>;
}

// The shared skills are the same for every caller, so their entries (and
// digests) are built once per Worker instance and reused.
let shared: Promise<BuiltSkill[]> | undefined;
function sharedSkills(): Promise<BuiltSkill[]> {
  if (PLAYBOOK_SKILL in SKILL_FILES) {
    throw new Error(`skills/${PLAYBOOK_SKILL}/ would clash with the per-company skill of the same name: rename the folder.`);
  }
  shared ??= Promise.all(
    Object.entries(SKILL_FILES).map(async ([name, files]) => ({
      entry: await skillEntry(`${SKILL_PREFIX}/${name}`, { ...files }),
      files,
    })),
  );
  return shared;
}

// The caller's company's playbook skill, built fresh from Neon on every
// request (so a change shows at once, with new digests), or undefined if
// the company has no playbook.
async function playbookSkill(ctx: TenantContext): Promise<BuiltSkill | undefined> {
  const playbook = await forTenant(ctx, (db) => readPlaybook(db, ctx.orgId));
  if (!playbook || !hasContent(playbook)) return undefined;
  const files = { "SKILL.md": renderPlaybookSkill(playbook) };
  return { entry: await skillEntry(`${SKILL_PREFIX}/${PLAYBOOK_SKILL}`, files), files };
}

// The file a skill:// URI names, if it is one of these skills.
function findFile(skills: BuiltSkill[], uri: string): SkillReadResult | undefined {
  for (const skill of skills) {
    const resource = Array.isArray(skill.entry.resources) ? skill.entry.resources.find((r) => r.uri === uri) : undefined;
    if (!resource) continue;
    const root = skill.entry.uri.slice(0, -"SKILL.md".length);
    const text = skill.files[uri.slice(root.length)];
    if (text === undefined) return undefined;
    return { text, mimeType: uri.endsWith(".md") ? "text/markdown" : "text/plain" };
  }
  return undefined;
}

const isPlaybookUri = (uri: string) => uri.startsWith(PLAYBOOK_URI.slice(0, -"SKILL.md".length));

// The skills extension for one request. Attach it to that request's server.
export function stockroomSkills(ctx: TenantContext): SkillsExtension {
  const source: SkillSource = {
    async list() {
      const skills = (await sharedSkills()).map((s) => s.entry);
      // If Neon can't be reached, the shared skills are still listed; the
      // playbook is left out this time rather than failing the whole list.
      try {
        const playbook = await playbookSkill(ctx);
        if (playbook) skills.push(playbook.entry);
      } catch (error) {
        logFailure("skills/list company-playbook", error);
      }
      return { skills };
    },
    async get(uri) {
      if (uri === PLAYBOOK_URI) return (await playbookSkill(ctx))?.entry;
      return (await sharedSkills()).find((s) => s.entry.uri === uri)?.entry;
    },
    async read(uri) {
      if (isPlaybookUri(uri)) {
        const playbook = await playbookSkill(ctx);
        return playbook ? findFile([playbook], uri) : undefined;
      }
      return findFile(await sharedSkills(), uri);
    },
  };
  return new SkillsExtension({ source, baseUri: SKILL_BASE_URI, cacheHint: CACHE_HINT });
}
