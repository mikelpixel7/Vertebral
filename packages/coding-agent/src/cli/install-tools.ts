import { ensureTool, getToolDisplayName, type ToolName, type ToolStatus } from "../utils/tools-manager.ts";

const VALID_TOOLS: readonly ToolName[] = ["rg", "fd"];

export function parseInstallToolsList(value: string): { tools: ToolName[]; invalid: string[] } {
	const tools: ToolName[] = [];
	const invalid: string[] = [];
	for (const raw of value.split(",")) {
		const name = raw.trim();
		if (!name) continue;
		if ((VALID_TOOLS as readonly string[]).includes(name)) {
			if (!tools.includes(name as ToolName)) tools.push(name as ToolName);
		} else {
			invalid.push(name);
		}
	}
	return { tools, invalid };
}

/**
 * `pi --install-tools rg,fd`: the explicit, consented download path. PI_OFFLINE still refuses,
 * because "install now" is not a request to bypass offline mode.
 * Returns the process exit code.
 */
export async function runInstallTools(
	tools: ToolName[],
	write: (line: string) => void = (line) => console.log(line),
	ensure: typeof ensureTool = ensureTool,
): Promise<number> {
	let failed = 0;
	for (const tool of tools) {
		const statuses: ToolStatus[] = [];
		const path = await ensure(tool, (status) => statuses.push(status), { allowDownload: true });
		for (const status of statuses) {
			write(status.message);
		}
		if (path === undefined) {
			failed++;
		} else {
			write(`${getToolDisplayName(tool)} available at ${path}`);
		}
	}
	if (failed > 0) {
		write(`Installed ${tools.length - failed} of ${tools.length} tool(s).`);
		return 1;
	}
	return 0;
}
