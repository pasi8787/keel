import http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export interface MockLlmToolCall {
	name: string;
	arguments: unknown;
	id?: string;
}

export interface MockLlmStep {
	matchLast?: string;

	/** 匹配第一条 user 消息（子会话首轮后会被 turn-context custom_message 或 steering 消息追加 user 内容）。 */
	initialUser?: string;

	matchTool?: string;

	nonStream?: boolean;

	match?: string;
	text?: string;
	reasoning?: string;
	toolCalls?: MockLlmToolCall[];

	delayMs?: number;

	status?: number;
	errorMessage?: string;

	truncateAfterChunks?: number;

	sticky?: boolean;
}

export interface RecordedLlmRequest {
	model?: string;
	stream?: boolean;
	messages: Array<{ role: string; content: unknown; [key: string]: unknown }>;
}

export interface MockOpenAiServer {
	baseUrl: string;
	requests: RecordedLlmRequest[];
	push(rules: MockLlmStep[]): void;
	clear(): void;
	close(): Promise<void>;
}

function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => {
				if (part && typeof part === "object" && "text" in part) return String((part as { text?: unknown }).text ?? "");
				return "";
			})
			.join("\n");
	}
	return content == null ? "" : JSON.stringify(content);
}

function pickRule(rules: MockLlmStep[], messages: RecordedLlmRequest["messages"], isStream: boolean): MockLlmStep {
	const users = messages.filter((m) => m.role === "user");
	const tools = messages.filter((m) => m.role === "tool");
	const lastUser = users.length ? contentToText(users[users.length - 1].content) : "";
	const firstUser = users.length ? contentToText(users[0].content) : "";
	const lastTool = tools.length ? contentToText(tools[tools.length - 1].content) : "";
	const blob = JSON.stringify(messages);

	const isContinuationProbe = blob.includes("续写文本");
	if (isContinuationProbe) return { text: "" };
	return (
		rules.find((r) => {
			const wantNonStream = r.nonStream === true;
			if (wantNonStream !== !isStream) return false;
			if (isContinuationProbe && r.nonStream !== true) return false;
			if (r.matchLast !== undefined && !lastUser.includes(r.matchLast)) return false;
			if (r.initialUser !== undefined && !firstUser.includes(r.initialUser)) return false;
			if (r.matchTool !== undefined && !lastTool.includes(r.matchTool)) return false;
			if (r.match !== undefined && !blob.includes(r.match)) return false;
			return true;
		}) ?? { text: "MOCK_DEFAULT_REPLY" }
	);
}

export async function startMockOpenAiLlm(): Promise<MockOpenAiServer> {
	const rules: MockLlmStep[] = [];
	const requests: RecordedLlmRequest[] = [];

	const server = http.createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const c of req) chunks.push(Buffer.from(c));
		const raw = Buffer.concat(chunks).toString("utf8");

		if (req.method === "POST" && req.url === "/__rules") {
			const body = JSON.parse(raw || "{}") as { clear?: boolean; rules?: MockLlmStep[] };
			if (body.clear) {
				rules.length = 0;
				requests.length = 0;
			}
			if (body.rules?.length) rules.push(...body.rules);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}

		if (req.method === "POST" && req.url?.endsWith("/chat/completions")) {
			let body: RecordedLlmRequest & Record<string, unknown> = { messages: [] };
			try {
				body = JSON.parse(raw) as RecordedLlmRequest & Record<string, unknown>;
			} catch {}
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const rawBlob = JSON.stringify(messages);
			const isProbe = rawBlob.includes("续写文本") || (body.stream === false && !rules.some((r) => r.nonStream));

			if (!isProbe) requests.push({ model: body.model, stream: body.stream, messages });
			const step = pickRule(rules, messages, body.stream !== false);
			if (!step.sticky && !("matchLast" in step) && !("matchTool" in step) && !("match" in step)) {
			} else if (!step.sticky) {
				const idx = rules.indexOf(step);
				if (idx >= 0) rules.splice(idx, 1);
			}
			const model = body.model || "mock-gpt";
			if (step.status && step.status >= 400) {
				res.writeHead(step.status, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: { message: step.errorMessage ?? `mock HTTP ${step.status}` } }));
				return;
			}

			if (body.stream === false) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						id: `chatcmpl-${Date.now()}`,
						object: "chat.completion",
						created: Math.floor(Date.now() / 1000),
						model,
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: step.text ?? null,
									...(step.toolCalls?.length
										? {
												tool_calls: step.toolCalls.map((tc, i) => ({
													id: tc.id ?? `call_${Date.now()}_${i}`,
													type: "function",
													function: {
														name: tc.name,
														arguments:
															typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
													},
												})),
											}
										: {}),
								},
								finish_reason: step.toolCalls?.length ? "tool_calls" : "stop",
							},
						],
					}),
				);
				return;
			}

			res.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			const id = `chatcmpl-${Date.now()}`;
			const send = (delta: Record<string, unknown>, finish: string | null = null) => {
				res.write(
					`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
				);
			};
			send({ role: "assistant" });

			if (step.toolCalls?.length) {
				step.toolCalls.forEach((tc, i) => {
					send({
						tool_calls: [
							{
								index: i,
								id: tc.id ?? `call_${Date.now()}_${i}`,
								type: "function",
								function: {
									name: tc.name,
									arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
								},
							},
						],
					});
				});
				send({}, "tool_calls");
			} else {
				const pieces = contentToText(step.text ?? "MOCK_DEFAULT_REPLY").match(/[\s\S]{1,8}/g) ?? [""];
				for (let i = 0; i < pieces.length; i++) {
					if (step.truncateAfterChunks !== undefined && i >= step.truncateAfterChunks) {
						res.destroy();
						return;
					}
					send({ content: pieces[i] });
					if (step.delayMs) await sleep(step.delayMs);
				}
				send({}, "stop");
			}
			res.write("data: [DONE]\n\n");
			res.end();
		}
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		push: (next) => rules.push(...next),
		clear: () => {
			rules.length = 0;
			requests.length = 0;
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}
