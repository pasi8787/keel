// Controlled ACP stdio adapter for E2E tests: advertises steer:false and supports interruptible SLOW_STREAM turns.
import readline from "node:readline";
import fs from "node:fs";

const logFile = process.env.FAKE_ACP_LOG;
const log = (s) => {
	if (logFile) fs.appendFileSync(logFile, `${Date.now()} ${s}\n`);
};

const rl = readline.createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let cancelled = false;
let seq = 0;

rl.on("line", async (line) => {
	let m;
	try {
		m = JSON.parse(line);
	} catch {
		return;
	}
	if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) return;
	const { id, method, params } = m;
	log(`${method || "response"} id=${id ?? ""}`);
	try {
		if (method === "initialize") {
			send({
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: 1,
					agentCapabilities: {
						loadSession: false,
						promptCapabilities: { text: true },
					},
					_meta: { steering: { supported: false } },
				},
			});
		} else if (method === "session/new") {
			send({ jsonrpc: "2.0", id, result: { sessionId: `fake-acp-${++seq}` } });
		} else if (
			method === "session/set_model" ||
			method === "session/set_config_option" ||
			method === "session/set_mode"
		) {
			send({ jsonrpc: "2.0", id, result: {} });
		} else if (method === "session/cancel") {
			cancelled = true;
			if (id !== undefined) send({ jsonrpc: "2.0", id, result: null });
		} else if (method === "session/prompt") {
			const text = (params?.prompt || []).map((c) => c.text || "").join("");
			const sid = params?.sessionId;
			const emit = (content) =>
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: sid,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: content } },
					},
				});
			if (text.includes("SLOW_STREAM")) {
				cancelled = false;
				for (let i = 0; i < 600; i++) {
					if (cancelled) break;
					emit(`tick${i} `);
					await new Promise((r) => setTimeout(r, 35));
				}
				send({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn" } });
			} else {
				const tag = text.match(/WARM_ACP_INIT|WARMUP_INIT|INTERRUPT_NOW|QUEUED_BY_ALT|QUEUED_BY_BTN/);
				const label = tag ? tag[0] : "GENERIC";
				emit(`REPLY_OK:${label}`);
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}
		} else if (id !== undefined) {
			send({ jsonrpc: "2.0", id, result: {} });
		}
	} catch (err) {
		log(`ERR ${err?.message}`);
		if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message || err) } });
	}
});

process.on("SIGTERM", () => process.exit(0));
