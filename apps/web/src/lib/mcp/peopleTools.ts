import type { McpAuthInfo } from "./oauth";
import { fail, scopeDenied, text, type ToolResult } from "./billingTools";
import type { createServiceClient } from "@/lib/supabase/admin";
import { MARK_THRESHOLD } from "@/lib/memberMarks";
import { PEOPLE_PATH, readReachOut } from "@/lib/memberMarksData";

/**
 * `reach_out_list` (T-538): the people members would like here, as /admin (Today) shows them: at least MARK_THRESHOLD
 * different members marked them. Read-only, `read` scope. Names, how they found us, who marked them and their notes;
 * never an email, phone or handle (lib/memberMarks.ts `PersonView`).
 */
export async function reachOutListHandler(admin: ReturnType<typeof createServiceClient>, auth: McpAuthInfo): Promise<ToolResult> {
  const denied = scopeDenied(auth, "reach_out_list", "read");
  if (denied) return denied;
  let people;
  try {
    people = await readReachOut(admin);
  } catch (e) {
    return fail(`Couldn't read the reach-out list: ${e instanceof Error ? e.message : String(e)}`);
  }
  const lines = [
    `## Reach out (${people.length})`,
    `People ${MARK_THRESHOLD} or more members marked "I'd like them here" on ${PEOPLE_PATH}. Someone reach out personally.`,
    "",
  ];
  if (people.length === 0) lines.push("Nobody yet.");
  for (const p of people) {
    lines.push(`- **${p.name}** (${p.sources.map((s) => `${s.label}, ${s.at.slice(0, 10)}`).join("; ")})`);
    if (p.about) lines.push(`  Works on: ${p.about}`);
    for (const m of p.marks) lines.push(`  - ${m.by}, ${m.at.slice(0, 10)}${m.note ? `: ${m.note}` : ""}`);
  }
  return text(lines.join("\n"));
}

export const REACH_OUT_DESCRIPTION =
  `Read-only. The "Reach out" list: people who aren't members (free day, a night, the stay-in-touch list, an application) and whom ` +
  `${MARK_THRESHOLD} or more members marked "I'd like them here", with who marked them, their notes, and how the person found us. ` +
  "No contact details.";
