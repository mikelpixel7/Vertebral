import type { BugReportBundle } from "./bug-report.ts";
import { bugReportFiles } from "./bug-report.ts";

export const ENV_BUG_REPORT_ENDPOINT = "VERTEBRAL_BUG_REPORT_URL";

/** Resolve the configured bug report upload URL, or undefined when remote upload is disabled. */
export function getBugReportUploadUrl(gatewayUrl?: string): string | undefined {
	const raw = (gatewayUrl ?? process.env[ENV_BUG_REPORT_ENDPOINT])?.trim();
	if (!raw) return undefined;
	try {
		const url = new URL("/v1/bug-reports", raw);
		return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}

interface UploadBugReportOptions {
	token?: string;
	signal?: AbortSignal;
	gatewayUrl?: string;
}

/** Upload a report as multipart form data to an explicitly configured Vertebral bug report endpoint. */
export async function uploadBugReport(
	bundle: BugReportBundle,
	options: UploadBugReportOptions = {},
): Promise<{ id: string }> {
	const uploadUrl = getBugReportUploadUrl(options.gatewayUrl);
	if (!uploadUrl) {
		throw new Error(
			`Bug report upload is disabled because no Vertebral bug report endpoint is configured. Set ${ENV_BUG_REPORT_ENDPOINT} or export as a zip archive instead.`,
		);
	}
	const body = new FormData();
	for (const file of bugReportFiles(bundle)) {
		body.append(file.name, new Blob([file.data], { type: file.contentType }), file.name);
	}
	const response = await fetch(uploadUrl, {
		method: "POST",
		headers: options.token ? { Authorization: `Bearer ${options.token}` } : undefined,
		body,
		signal: options.signal,
	});
	const json = (await response.json().catch(() => null)) as {
		ok?: boolean;
		bug_report?: { id?: string };
		error?: string;
		description?: string;
	} | null;
	if (response.ok && json?.ok === true && typeof json.bug_report?.id === "string") {
		return { id: json.bug_report.id };
	}
	const detail = json && !json.ok ? json.description || json.error : undefined;
	throw new Error(`Bug report upload failed: ${detail || response.statusText || response.status}`);
}
