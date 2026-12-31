// A routing group answers HTTP 402 or 429 only after every member is out of quota, capped, or refused.
import { formatTimeRemaining } from "../utils/quotas-severity.js";

const MIN_OFF_MS = 15 * 60_000;
const MAX_OFF_MS = 7 * 24 * 60 * 60_000;

export interface GroupOff {
  until: number;
  status: number;
}

export type Groups = Map<string, GroupOff>;

export function isGroup(id: string): boolean {
  return /(?:^|\/)group\/[^/]+$/.test(id);
}

function parseRetryAfter(headers: Headers | Record<string, string>, now: number): number {
  const value = headers instanceof Headers
    ? headers.get("retry-after")
    : Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
  if (!value) return 0;
  const trimmed = value.trim();
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - now;
  return Number.isFinite(ms) ? ms : 0;
}

/** Records a group HTTP response and returns the state transition, if any. */
export function recordGroupResponse(
  groups: Groups,
  id: string,
  status: number,
  headers: Headers | Record<string, string>,
  now = Date.now(),
): "off" | "on" | undefined {
  if (status >= 200 && status < 300) {
    return groups.delete(id) ? "on" : undefined;
  }
  if (status !== 402 && status !== 429) return undefined;
  const wasOff = getGroupOff(groups, id, now);
  const delay = Math.min(MAX_OFF_MS, Math.max(MIN_OFF_MS, parseRetryAfter(headers, now)));
  groups.set(id, { until: now + delay, status });
  return wasOff ? undefined : "off";
}

/** Returns the active off state for a group, clearing it once expired. */
export function getGroupOff(groups: Groups, id: string, now = Date.now()): GroupOff | undefined {
  const state = groups.get(id);
  if (!state) return undefined;
  if (state.until <= now) {
    groups.delete(id);
    return undefined;
  }
  return state;
}

export function formatGroupOff(state: GroupOff, now = Date.now()): string {
  return `off ~${formatTimeRemaining(state.until, now)} (HTTP ${state.status})`;
}
