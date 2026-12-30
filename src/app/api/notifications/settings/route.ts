import type { NextRequest } from "next/server";
import { can, withOrgContext, type OrgContext } from "@/lib/auth/context";
import { channelRules } from "@/lib/channels/rules.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { parseNotificationSettings, type NotificationSettingsResponse } from "@/lib/notifications/rules";
import { loadSettings, saveSettings } from "@/lib/notifications/store.server";
import { noticeMailer } from "@/lib/notifications/sweep.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

async function settingsFor(ctx: OrgContext): Promise<NotificationSettingsResponse> {
  return {
    ...(await loadSettings(ctx.userId)),
    emailAvailable: noticeMailer() !== null,
    emailAddress: ctx.userEmail,
    timeZone: (await channelRules("general")).timeZone,
    canReview: can(ctx, { approvals: ["review"] }),
  };
}

/** What the signed-in person wants to be told about, in this organization. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json(await settingsFor(ctx)));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const settings = parseNotificationSettings(await readCrmJson(request));
      if (!settings) throw new CrmConfigurationValidationError("Send off (a list of notification kinds), email (true or false) and briefing (at, weekdays)");
      await saveSettings(ctx.userId, settings);
      return Response.json(await settingsFor(ctx));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
