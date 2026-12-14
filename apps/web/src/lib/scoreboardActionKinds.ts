/** The kinds of recommended action (lib/scoreboardActions.ts) and their labels: one list for the page and the MCP.
 *  Its own file so the page's client list can import it without the rules' server-only imports. */
export const ACTION_KIND_LABEL = {
  goal_pace_members: "Goal pace",
  goal_pace_revenue: "Goal pace",
  past_due: "Past due",
  set_to_end: "Set to end",
  left_recently: "Left recently",
  new_member: "New member",
  pass_buyer: "Day-pass buyer",
  frequent_guest: "Regular guest",
  promote_night: "Promote a night",
} as const;

export type ActionKind = keyof typeof ACTION_KIND_LABEL;

/** A mark on a recommended action (T-687: Not relevant is a Done with a required reason). */
export type ActionMark = "done" | "not_now" | "not_relevant" | "open";
export const ACTION_MARKS: readonly ActionMark[] = ["done", "not_now", "not_relevant", "open"];
export const MARK_WORDS: Record<Exclude<ActionMark, "open">, string> = { done: "Done", not_now: "Not now", not_relevant: "Not relevant" };

/** A reason's length: Not relevant needs one of at least REASON_MIN characters (trimmed); none may pass REASON_MAX. */
export const REASON_MIN = 3;
export const REASON_MAX = 400;

/** A reason as one line of plain text: control, zero-width and direction characters and line breaks become spaces,
 *  runs of space one. The
 *  browser, the route and the MCP all use this, so what's counted, stored and shown is the same text, and a reason
 *  can't pose as more list lines where it's printed (recommended_actions). */
export const normalizeReason = (s: string): string =>
  s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
