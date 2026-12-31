// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/g;
const EMAIL_PATTERN = /(?:"(?:[^"\\]|\\.)*"|[\p{L}\p{M}\p{N}_.!#$%&'*+/=?^`{|}~-]+)@[\p{L}\p{M}\p{N}](?:[\p{L}\p{M}\p{N}.-]*[\p{L}\p{M}\p{N}])?/giu;

/** Strip terminal control characters from external display strings. */
export function sanitizeText(value: unknown, fallback = "", maxLen = 160): string {
  if (typeof value !== "string") return fallback;
  return value.replace(CONTROL_CHARS, " ").slice(0, maxLen);
}

/** Preserve matching identifiers intact while rejecting control characters and oversized strings. */
export function cleanIdentity(value: unknown, maxLen = 160): string {
  if (typeof value !== "string" || value.length > maxLen || CONTROL_CHARS.test(value)) {
    CONTROL_CHARS.lastIndex = 0;
    return "";
  }
  CONTROL_CHARS.lastIndex = 0;
  return value;
}

/** Mask email local parts in user-facing output while keeping domains readable. */
export function maskEmails(text: string): string {
  return text.replace(EMAIL_PATTERN, email => {
    const at = email.lastIndexOf("@");
    const first = email.startsWith('"') ? "" : Array.from(email)[0] ?? "";
    return `${first}***${email.slice(at)}`;
  });
}
