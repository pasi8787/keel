import type { FilesPort } from "./core/runtime/contracts/files.js";
import type { ServerLang } from "./core/runtime/i18n.js";
import { FilesService } from "./files-service.js";

export interface CoreFilesSinks {
	emit(msg: import("../shared/protocol.js").ServerMessage): void;
	isDisposed(): boolean;

	getCwd(): string;

	getActiveCwd(): string;
	getLang?: () => ServerLang;
	getUploadMaxBytes?: () => number;
	onReadOnlyReject?: (operation: string) => boolean;
}

export function createCoreFiles(options: CoreFilesSinks): FilesPort {
	const service = new FilesService({
		emit: (msg) => options.emit(msg),
		isDisposed: () => options.isDisposed(),
		getCwd: () => options.getCwd(),
		getActiveCwd: () => options.getActiveCwd(),
		onReadOnlyReject: options.onReadOnlyReject,
		getLang: options.getLang,
		getUploadMaxBytes: options.getUploadMaxBytes,
	});
	return service;
}
