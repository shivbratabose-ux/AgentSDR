import { redirect } from "next/navigation";
import { HOME_PATH } from "@/lib/navigation/home";

/**
 * The app has no landing page: "/" opens the workspace (proxy.ts sends a
 * visitor without a session to sign-in first). The website lives in its own
 * repository and is not part of a self-hosted install.
 */
export default function Home() {
  redirect(HOME_PATH);
}
