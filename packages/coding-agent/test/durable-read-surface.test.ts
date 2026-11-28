import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { createDurableSession } from "./utilities/durable-session.ts";
import { assertMirrorCurrent } from "./utilities/mirror-probe.ts";

it("reads committed session metadata synchronously after configure", async () => {
	const target = await createDurableSession();
	const { session, conversation, harness, mirror, model } = target;
	try {
		const { tools } = await conversation.agent(ctx);
		await conversation.configure(
			{
				model: { provider: model.provider, modelId: model.id },
				thinkingLevel: "high",
				instructions: "Fixture instructions",
				tools: tools.filter(({ name }) => name === "read" || name === "codemode"),
			},
			ctx,
		);
		const actual = {
			state: session.state,
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			streaming: session.isStreaming,
			idle: session.isIdle,
			compacting: session.isCompacting,
			retrying: session.isRetrying,
			attempt: session.retryAttempt,
			pending: session.pendingMessageCount,
			steering: session.getSteeringMessages(),
			followUp: session.getFollowUpMessages(),
			active: session.getActiveToolNames(),
			callable: session.getCallableToolNames(),
			sessionId: session.sessionId,
		};
		await assertMirrorCurrent(target);
		const agent = await conversation.agent(ctx);
		expect(await harness.snapshot(AgentDoc, conversation.id, ctx)).toEqual(mirror.agent);
		expect(actual).toMatchObject({
			state: { model, thinkingLevel: agent.thinkingLevel, isStreaming: false, tools: agent.tools },
			model,
			thinkingLevel: agent.thinkingLevel,
			streaming: mirror.live?.run !== undefined,
			idle: true,
			compacting: false,
			retrying: false,
			attempt: 0,
			pending: mirror.inbox?.items.length ?? 0,
			steering: [],
			followUp: [],
			active: agent.tools.map(({ name }) => name),
			callable: agent.callable.map(({ name }) => name),
			sessionId: mirror.provider?.sessionId,
		});
		expect(await session.getSystemPrompt()).toContain("<instructions>\nFixture instructions\n</instructions>");
	} finally {
		await target.dispose();
	}
});

it("renders the selected model in the same turn as awaited setModel", async () => {
	const target = await createDurableSession({
		faux: {
			models: [
				{ id: "a", name: "Model A" },
				{ id: "b", name: "Model B" },
			],
		},
	});
	try {
		initTheme("dark");
		const footer = new FooterComponent(target.session, {
			getGitBranch: () => null,
			getAvailableProviderCount: () => 1,
			getExtensionStatuses: () => new Map(),
			onBranchChange: () => () => {},
		});
		const b = target.faux.getModel("b")!;
		await target.session.setModel(b);
		const lines = footer.render(120);
		await assertMirrorCurrent(target);
		expect(lines.some((line) => line.includes(b.name))).toBe(true);
	} finally {
		await target.dispose();
	}
});

it("counts 150 full-history entries and reads the entire model context", async () => {
	const target = await createDurableSession();
	const { conversation, mirror, session } = target;
	try {
		await conversation.commit(async (tx) => {
			for (let i = 0; i < 150; i++) {
				await tx.appendEntry(conversation.id, {
					kind: "fixture",
					model: [{ role: "user", content: `Message ${i}`, timestamp: i }],
				});
			}
		}, ctx);
		await assertMirrorCurrent(target);
		expect(mirror.entries.length).toBeLessThan(150);
		expect(await session.getSessionStats()).toMatchObject({ userMessages: 150, totalMessages: 150 });
		expect(await session.getMessages()).toStrictEqual((await conversation.context(ctx)).messages);
	} finally {
		await target.dispose();
	}
});
