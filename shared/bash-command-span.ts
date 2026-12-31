export interface BashCommandSpan {
	index: number;
	length: number;
	text: string;
	prefixOnly: boolean;
}

const COMMAND_SEPARATORS = new Set([";", "&", "|", "\n", "\r", ")"]);

/**
 * Expand a bash regex trigger match `[matchStart, matchEnd)` to the full simple-command
 * operand span for approver display & inline highlighting.
 *
 * If the target cannot be reliably parsed (e.g. unclosed quote, trailing backslash, or
 * command substitution like `$(...)` / backticks), falls back to the raw trigger match
 * with `prefixOnly: true` so the UI never misrepresents a prefix as the complete target.
 */
export function expandBashCommandSpan(command: string, matchStart: number, matchEnd: number): BashCommandSpan {
	const safeStart = Math.max(0, Math.min(matchStart, command.length));
	const safeEnd = Math.max(safeStart, Math.min(matchEnd, command.length));
	const fallback = (): BashCommandSpan => ({
		index: safeStart,
		length: safeEnd - safeStart,
		text: command.slice(safeStart, safeEnd),
		prefixOnly: true,
	});

	let quote: "'" | '"' | null = null;
	let escaped = false;
	let lastTokenEnd = safeStart;

	for (let i = safeStart; i < command.length; i++) {
		const ch = command[i];
		if (escaped) {
			escaped = false;
			lastTokenEnd = i + 1;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			lastTokenEnd = i + 1;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				escaped = true;
				lastTokenEnd = i + 1;
				continue;
			}
			if (ch === '"') {
				quote = null;
				lastTokenEnd = i + 1;
				continue;
			}
			if (i >= safeEnd && (ch === "`" || (ch === "$" && command[i + 1] === "("))) {
				return fallback();
			}
			lastTokenEnd = i + 1;
			continue;
		}

		if (ch === "\\") {
			escaped = true;
			lastTokenEnd = i + 1;
			continue;
		}
		if (ch === "'" || ch === '"') {
			// A quote immediately following a non-whitespace char at/after matchEnd
			// is closing an outer quote that started before matchStart (e.g. `echo "rm -rf /"`).
			if (i >= safeEnd && i > safeStart && !/\s/.test(command[i - 1])) {
				break;
			}
			quote = ch;
			lastTokenEnd = i + 1;
			continue;
		}
		if (i >= safeEnd && (ch === "`" || (ch === "$" && command[i + 1] === "("))) {
			return fallback();
		}
		if (i >= safeEnd && COMMAND_SEPARATORS.has(ch)) {
			break;
		}
		if (ch === " " || ch === "\t") {
			continue;
		}
		lastTokenEnd = i + 1;
	}

	if (quote !== null || escaped) {
		return fallback();
	}

	const finalEnd = Math.max(safeEnd, lastTokenEnd);
	return {
		index: safeStart,
		length: finalEnd - safeStart,
		text: command.slice(safeStart, finalEnd),
		prefixOnly: false,
	};
}
