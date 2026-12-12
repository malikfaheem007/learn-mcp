import {
  SkillsExtension,
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { SKILL_FILES } from "../skills/dist/skills";
import type { TenantContext } from "./tenant";

// Stockroom's skills (Skills over MCP, step 10): packaged know-how that
// teaches the model how to do a job with this server's tools, such as the
// monthly sales review. Each skill is a folder in skills/, versioned in git
// next to the tools it uses, and packed into skills/dist/skills.ts by
// `npm run build:skills`.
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
//   request), so a per-company skill can only ever be the caller's own.
// - The cache scope. Everything is "private" with no lifetime: a skill list
//   that differs by company must never sit in a shared cache. The hint is one
//   per extension and a server takes only one skills extension, so the
//   shared skill is private too; it costs little, and nothing can leak.
// - What appears in resources/list: nothing. Skills are found through
//   skills/list; resources/list stays the widgets (as before).

export const SKILL_BASE_URI = "skill://";
// The first segment of every skill's URI, so ours never collide with another
// server's skill of the same name: skill://stockroom/<name>/SKILL.md.
export const SKILL_PREFIX = "stockroom";

const CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

interface BuiltSkill {
  entry: Skill;
  files: Readonly<Record<string, string>>;
}

// The shared skills are the same for every caller, so their entries (and
// digests) are built once per Worker instance and reused.
let shared: Promise<BuiltSkill[]> | undefined;
function sharedSkills(): Promise<BuiltSkill[]> {
  shared ??= Promise.all(
    Object.entries(SKILL_FILES).map(async ([name, files]) => ({
      entry: await skillEntry(`${SKILL_PREFIX}/${name}`, { ...files }),
      files,
    })),
  );
  return shared;
}

// The skills this caller may see. The tenant context isn't used yet: every
// skill here is shared. A company's own skill joins this list in a later step.
async function skillsFor(_ctx: TenantContext): Promise<BuiltSkill[]> {
  return sharedSkills();
}

// The file a skill:// URI names, if it is one of this caller's skills.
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

// The skills extension for one request. Attach it to that request's server.
export function stockroomSkills(ctx: TenantContext): SkillsExtension {
  const source: SkillSource = {
    async list() {
      return { skills: (await skillsFor(ctx)).map((s) => s.entry) };
    },
    async get(uri) {
      return (await skillsFor(ctx)).find((s) => s.entry.uri === uri)?.entry;
    },
    async read(uri) {
      return findFile(await skillsFor(ctx), uri);
    },
  };
  return new SkillsExtension({ source, baseUri: SKILL_BASE_URI, cacheHint: CACHE_HINT });
}
