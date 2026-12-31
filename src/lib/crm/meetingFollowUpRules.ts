import type { CrmDraftMeetingFollowUp } from "./schema";

/**
 * What a lead was waiting for before its meeting's follow-up email was asked
 * for, once that email was sent or discarded; null when that time has passed.
 */
export function resumeAfterMeetingFollowUp(draft: { meetingFollowUp: CrmDraftMeetingFollowUp | null }, now: Date): Date | null {
  const at = draft.meetingFollowUp?.resumeAt ? new Date(draft.meetingFollowUp.resumeAt) : null;
  return at && at > now ? at : null;
}
