import { redirect } from "next/navigation";
import { HOME_PATH } from "@/lib/navigation/home";

/** This section's overview is the Today page. */
export default function CrmOverviewPage() {
  redirect(HOME_PATH);
}
