import Link from "next/link";

/** The parts of a profile the nudge asks for, in the order it names them. */
export type ProfileGap = "photo" | "bio" | "working_on";

const WORDS: Record<ProfileGap, string> = {
  photo: "a photo",
  bio: "a short bio",
  working_on: "what you're working on",
};

/** Pure: what's missing from a profile. */
export function profileGaps(m: { profile_photo_url: string | null; bio: string | null; working_on?: string | null }): ProfileGap[] {
  const gaps: ProfileGap[] = [];
  if (!m.profile_photo_url?.trim()) gaps.push("photo");
  if (!m.bio?.trim()) gaps.push("bio");
  if (!m.working_on?.trim()) gaps.push("working_on");
  return gaps;
}

/** "a photo, a short bio and what you're working on". */
function list(gaps: readonly ProfileGap[]): string {
  const w = gaps.map((g) => WORDS[g]);
  return w.length < 2 ? w.join("") : `${w.slice(0, -1).join(", ")} and ${w[w.length - 1]}`;
}

/**
 * One line on /portal while a profile is missing a photo, a bio or what they're working on (T-663; Benjamin at the
 * 2026-12-09 family meeting: everyone fills in their profile within 72 hours). Shown only with gaps.
 */
export function ProfileNudge({ gaps }: { gaps: readonly ProfileGap[] }) {
  if (gaps.length === 0) return null;
  return (
    <p className="text-sm border-l-2 border-sage pl-3" data-testid="profile-nudge">
      Add {list(gaps)} to your profile, so people in the hub know who you are and what to ask you about.{" "}
      <Link href="/portal/profile" className="text-sage hover:underline whitespace-nowrap">Finish your profile →</Link>
    </p>
  );
}
