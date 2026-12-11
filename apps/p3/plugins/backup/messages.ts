// The backup plugin's texts people see: its refusals the owner can cause.

import { defineMessages } from "@vertebral/p3/v1";

/** The backup plugin's messages, by key. */
export const messages = defineMessages("backup", {
	en: {
		noSession: "This session does not exist any more.",
	},
});
