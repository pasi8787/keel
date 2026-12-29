import { promises as fsPromises } from "node:fs";
import {
	healthyRepairResult,
	isTranscriptHealthyCached,
	rememberHealthyTranscriptSig,
	repairSessionFileFromText,
	type SessionFileRepair,
} from "./compaction-markers.js";
import {
	appendDanglingResults,
	forgetHealthyDangling,
	healDanglingToolCallsInText,
	isDanglingHealthyCached,
	probeTailDangling,
	rememberHealthyDangling,
	type DanglingCause,
} from "./dangling-tools.js";
import { scanTranscriptForRepair } from "./transcript-scan.js";
import { TranscriptHealthStore } from "./transcript-health-store.js";

export interface PreparedTranscript {
	repair: SessionFileRepair | null;

	repairError?: string;
	healed: number;

	read: boolean;

	path?: "fast" | "full";
}

function sigOf(st: { mtimeMs: number; size: number }): string {
	return `${st.mtimeMs}:${st.size}`;
}

export async function prepareTranscriptForOpen(
	filePath: string,
	cause: DanglingCause = "generic",
	dataDir?: string,
): Promise<PreparedTranscript> {
	let st: { mtimeMs: number; size: number };
	try {
		st = await fsPromises.stat(filePath);
	} catch {
		return { repair: null, healed: 0, read: false };
	}
	const sig = sigOf(st);
	const repairHealthy = isTranscriptHealthyCached(filePath, sig);
	const danglingHealthy = isDanglingHealthyCached(filePath, sig);
	const store = TranscriptHealthStore.open(dataDir);
	if (repairHealthy && danglingHealthy) {
		return { repair: healthyRepairResult(filePath), healed: 0, read: false, path: "fast" };
	}
	if (store && (await store.lookup(filePath, sig))) {
		rememberHealthyTranscriptSig(filePath, sig);
		rememberHealthyDangling(filePath, sig);
		return { repair: healthyRepairResult(filePath), healed: 0, read: false, path: "fast" };
	}

	const repairClean = repairHealthy || (await scanTranscriptForRepair(filePath)).clean;
	if (repairClean) {
		const probe = danglingHealthy ? { lastId: null, dangling: [] } : await probeTailDangling(filePath);
		if (probe) {
			let healed = 0;
			if (probe.dangling.length > 0 && probe.lastId) {
				try {
					healed = appendDanglingResults(filePath, probe.lastId, probe.dangling, cause);
				} catch {
					healed = 0;
				}
			}
			if (healed >= 0) {
				rememberHealthy(store, filePath, await statSig(filePath, sig));
			} else {
				forgetHealthyDangling(filePath);
			}
			return { repair: healthyRepairResult(filePath), healed, read: true, path: "fast" };
		}
	}

	return repairWholeFile(filePath, repairHealthy, danglingHealthy, sig, cause, store);
}

/** 内存两个缓存 + 磁盘索引一起记：三个地方认的是同一个签名。 */
function rememberHealthy(store: TranscriptHealthStore | undefined, filePath: string, sig: string): void {
	rememberHealthyDangling(filePath, sig);
	rememberHealthyTranscriptSig(filePath, sig);
	store?.remember(filePath, sig);
}

async function statSig(filePath: string, fallback: string): Promise<string> {
	try {
		return sigOf(await fsPromises.stat(filePath));
	} catch {
		return fallback;
	}
}

async function repairWholeFile(
	filePath: string,
	repairHealthy: boolean,
	danglingHealthy: boolean,
	sig: string,
	cause: DanglingCause,
	store: TranscriptHealthStore | undefined,
): Promise<PreparedTranscript> {
	let raw: string;
	try {
		raw = await fsPromises.readFile(filePath, "utf8");
	} catch {
		return { repair: null, healed: 0, read: false };
	}

	const outcome = repairHealthy ? null : await repairSessionFileFromText(filePath, raw);
	if (outcome && !outcome.ok) {
		return { repair: null, repairError: outcome.error, healed: 0, read: true, path: "full" };
	}
	const repair = outcome && outcome.ok ? outcome.repair : healthyRepairResult(filePath);
	if (repair.changed) {
		forgetHealthyDangling(filePath);
		return { repair, healed: 0, read: true, path: "full" };
	}

	let healed = 0;
	if (!danglingHealthy) {
		try {
			healed = healDanglingToolCallsInText(filePath, raw, cause);
		} catch {
			healed = 0;
		}
	}

	if (healed >= 0) {
		rememberHealthy(store, filePath, healed > 0 ? await statSig(filePath, sig) : sig);
	} else {
		forgetHealthyDangling(filePath);
	}
	return { repair, healed, read: true, path: "full" };
}
