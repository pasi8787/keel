import type { UiMessage } from "../../../../../shared/protocol.js";
import { serializeMessage } from "../../serialize.js";
import type { AnySessionEntry } from "../../session-branch.js";
import { buildSessionTranscript, projectSessionText, type SessionTranscript } from "../../session-projection.js";

export interface TranscriptProjection {
	messages: UiMessage[];
}

export interface ProjectionResult {
	projection: TranscriptProjection;

	leafId: string | null;

	skippedLines: number;
}

function countLines(text: string): { nonBlank: number; unparsable: number } {
	let nonBlank = 0;
	let unparsable = 0;
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		nonBlank += 1;
		try {
			JSON.parse(line);
		} catch {
			unparsable += 1;
		}
	}
	return { nonBlank, unparsable };
}

function projectOf(transcript: SessionTranscript, startSeq: number): ProjectionResult {
	const messages: UiMessage[] = [];
	let seq = startSeq;
	let skippedLines = 0;
	for (const entry of transcript.entries) {
		for (const message of entry.messages) {
			const ui = serializeMessage(message, seq);
			seq += 1;
			if (!ui) {
				skippedLines += 1;
				continue;
			}
			messages.push(ui);
		}
	}
	return { projection: { messages }, leafId: transcript.leafId, skippedLines };
}

function unavailable(skippedLines: number): ProjectionResult {
	return { projection: { messages: [] }, leafId: null, skippedLines };
}

export function projectTranscriptText(text: string, opts?: { seq?: number }): ProjectionResult {
	const { nonBlank, unparsable } = countLines(text);
	try {
		const result = projectOf(projectSessionText(text), opts?.seq ?? 0);
		return { ...result, skippedLines: result.skippedLines + unparsable };
	} catch {
		return unavailable(nonBlank);
	}
}

export function projectTranscriptEntries(entries: readonly unknown[]): ProjectionResult {
	try {
		return projectOf(buildSessionTranscript(entries as AnySessionEntry[]), 0);
	} catch {
		return unavailable(entries.length);
	}
}
