import { RequiresPlatform } from "@/components/settings/RequiresPlatform";
import { MAIL_PROVIDERS } from "@/lib/outreach/mailProvider";

/**
 * The Email section (campaigns, the Master Inbox and its notes and tasks)
 * runs on Google Workspace or Microsoft 365, so it waits until one is connected, the way
 * /linkedin waits on Unipile. Each page supplies its own padding, so only the
 * Connect prompt gets it here.
 */

// Reads the database (is an email provider connected?), so the segment renders per request.
export const dynamic = "force-dynamic";

export default function OutreachLayout({ children }: { children: React.ReactNode }) {
  return (
    <RequiresPlatform platform={MAIL_PROVIDERS} className="h-full overflow-auto bg-bg-white-0 px-4 py-5 sm:px-6 sm:py-6 lg:px-8">
      {children}
    </RequiresPlatform>
  );
}
