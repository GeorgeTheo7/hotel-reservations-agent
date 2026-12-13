// The owner's actions on one email (D10, D40, D45, D49, D67). The server decides every
// action (D84 (4)); this module only sends them and words the answers for the owner.
import { ApiError, NoAnswer, call } from "./api";
import { hotelTime } from "./emails";
import type { ActionError, ActionWarning, ApproveResult, DraftOffer, EditResult } from "./types";

export const HOLD_HOURS = 48; // D9: a hold lasts 48 h from approval

export async function approve(draftId: number, version: number, confirmWarnings: boolean): Promise<ApproveResult> {
  const body = { version, confirm_warnings: confirmWarnings };
  return (await call("POST", `/drafts/${String(draftId)}/approve`, body)) as ApproveResult;
}

export async function edit(draftId: number, body: string, baseVersion: number): Promise<EditResult> {
  const sent = { body, base_version: baseVersion };
  return (await call("POST", `/drafts/${String(draftId)}/versions`, sent)) as EditResult;
}

export async function reject(draftId: number): Promise<void> {
  await call("POST", `/drafts/${String(draftId)}/reject`);
}

export async function closeEmail(emailId: number): Promise<void> {
  await call("POST", `/emails/${String(emailId)}/close`);
}

export async function reopenEmail(emailId: number): Promise<void> {
  await call("POST", `/emails/${String(emailId)}/reopen`);
}

/** What approving will do, as the confirmation asks it: who gets the reply and which
 * rooms are held until when (the server sets the exact time when it commits). */
export function approveQuestion(guest: string, offers: DraftOffer[], now: Date): string {
  const held = offers.filter((offer) => offer.hold);
  if (held.length === 0) return `Send this reply to ${guest}? No rooms will be held.`;
  const rooms = held
    .map((o) => `${String(o.rooms)} ${o.room_type_name} ${o.rooms === 1 ? "room" : "rooms"}, ${o.check_in} to ${o.check_out}`)
    .join("; ");
  const until = hotelTime(new Date(now.getTime() + HOLD_HOURS * 3_600_000).toISOString());
  return `Send this reply to ${guest} and hold ${rooms} until ${until}?`;
}

/** The 422 warnings to confirm before sending anyway (D63, D77), or null. */
export function warningsOf(error: unknown): ActionWarning[] | null {
  if (!(error instanceof ApiError) || error.status !== 422) return null;
  return (error.body as ActionError).warnings ?? [];
}

/** Why an action was refused, for the owner. The page reloads after every refusal, so
 * the text says what the owner now sees. */
export function refusal(error: unknown): string {
  if (error instanceof NoAnswer) return "The server did not answer. Nothing was changed; try again.";
  if (!(error instanceof ApiError)) return "Something went wrong. Nothing was changed; try again.";
  const body = (error.body ?? {}) as ActionError;
  if (error.status === 404) return "This email or draft no longer exists.";
  if (error.status !== 409) return "The action failed. Nothing was changed; try again.";
  switch (body.error) {
    case "stale_version":
      return `A newer version (${String(body.latest)}) was saved meanwhile. It is shown now: read it before you approve.`;
    case "expired":
      return "This draft was more than 72 hours old and has expired: nothing was sent, no room was held.";
    case "invalidated":
      return `The offer is no longer available, so nothing was sent and no room was held. The email is escalated: reply by hand. (${(body.reasons ?? []).join("; ")})`;
    default:
      return "This action is no longer possible: the email changed meanwhile. Its current state is shown.";
  }
}
