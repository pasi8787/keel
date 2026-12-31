const DISPOSED_REASON = "plugin activation is disposed";

const refused =
	<T>(value: T) =>
	(): Promise<T> =>
		Promise.resolve(value);

export const STALE_REFUSALS: Record<string, () => unknown> = {
	broadcast: () => {},
	notify: () => {},
	"notifications.push": () => null,
	sendTo: () => {},
	"events.emit": () => {},
	"leftPanel.setRunning": () => {},
	"leftPanel.clear": () => {},

	"ui.register": () => () => {},
	"ui.update": () => {},
	"ui.patch": () => {},
	"ui.remove": () => {},
	"ui.arrange": () => {},
	chat: refused({ ok: false, conversationId: "", clientId: "", error: DISPOSED_REASON }),
	newChat: refused({ conversationId: "", clientId: "", error: DISPOSED_REASON }),
	chatWait: refused({ ok: false, error: DISPOSED_REASON }),
	prompt: refused({ ok: false, error: DISPOSED_REASON }),
	steer: refused({ ok: false, error: DISPOSED_REASON }),
	abortRun: refused({ ok: false, error: DISPOSED_REASON }),
	execCommand: refused({ ok: false, error: DISPOSED_REASON }),
	bash: refused({ ok: false, output: "", error: DISPOSED_REASON }),
	"llm.complete": refused({ ok: false, error: DISPOSED_REASON }),
	"mcp.install": refused({ ok: false, error: DISPOSED_REASON }),
	"mcp.promptInstall": refused({ ok: false, error: DISPOSED_REASON }),
	ensureDeps: refused(false),
	"project.create": refused({ ok: false, error: DISPOSED_REASON, log: [] as string[], dir: "" }),
	requestPermission: refused(false),
	"sessions.trash.list": refused([]),
	"sessions.trash.trash": refused({ ok: false, error: DISPOSED_REASON }),
	"sessions.trash.restore": refused({ ok: false, error: DISPOSED_REASON }),
	"sessions.trash.purge": refused({ ok: false, error: DISPOSED_REASON }),
};

export interface PluginFacadeGuardOptions {
	isCurrent: () => boolean;

	onRefuse?: (path: string) => void;
}

export function guardPluginFacade<T extends object>(facade: T, options: PluginFacadeGuardOptions): T {
	const cache = new Map<string, object>();
	const fnCache = new Map<string, (...args: unknown[]) => unknown>();
	const wrap = <O extends object>(target: O, prefix: string): O => {
		const hit = cache.get(prefix);
		if (hit) return hit as O;
		const proxy = new Proxy(target, {
			get: (obj, key) => {
				const path = prefix ? `${prefix}.${String(key)}` : String(key);
				const value = Reflect.get(obj, key);
				if (typeof value !== "function") {
					if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
						return wrap(value, path);
					return value;
				}
				const cachedFn = fnCache.get(path);
				if (cachedFn) return cachedFn;
				const wrapped = (...args: unknown[]) => {
					if (options.isCurrent()) return Reflect.apply(value, obj, args);
					const refusal = STALE_REFUSALS[path];
					if (!refusal) return Reflect.apply(value, obj, args);
					options.onRefuse?.(path);
					return refusal();
				};
				fnCache.set(path, wrapped);
				return wrapped;
			},
		});
		cache.set(prefix, proxy);
		return proxy as O;
	};
	return wrap(facade, "");
}
