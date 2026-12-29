/** Text someone else wrote (a member's name) made safe for a Telegram `parse_mode: "Markdown"` message: no links, no broken entities. */
export const escapeTelegramMarkdown = (text: string) => text.replace(/[_*`[]/g, "\\$&");
