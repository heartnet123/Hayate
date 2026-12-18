import { getSlackSettings } from "$lib/server/slack-settings";

import type { LayoutServerLoad } from "./$types";

export const load: LayoutServerLoad = ({ locals }) => ({
  slack: locals.user ? getSlackSettings() : null,
  user: locals.user,
});
