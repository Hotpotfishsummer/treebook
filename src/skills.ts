import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Harness skills the user has mounted (dsh: $DSH_HOME/skills/<name>/SKILL.md).
// The reader lets each book carry selected skills as prompt files; content
// stays in the harness, the scaffold only records name + path.
export interface SkillInfo {
  name: string;
  description: string;
  path: string;
}

export function listSkills(): { source: string | null; skills: SkillInfo[] } {
  const dir =
    process.env.TREEBOOK_SKILLS_DIR ||
    path.join(process.env.DSH_HOME || path.join(os.homedir(), "dsh", "dsh-home"), "skills");
  try {
    const skills: SkillInfo[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillMd = path.join(dir, entry.name, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      const head = fs.readFileSync(skillMd, "utf8").slice(0, 2000);
      const name = head.match(/^name:\s*(.+)$/m)?.[1]?.trim() || entry.name;
      const description = head.match(/^description:\s*(.+)$/m)?.[1]?.trim() || "";
      skills.push({ name, description, path: skillMd });
    }
    return { source: dir, skills: skills.sort((a, b) => a.name.localeCompare(b.name)) };
  } catch {
    return { source: null, skills: [] };
  }
}
