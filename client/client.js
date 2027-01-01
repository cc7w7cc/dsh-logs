// dsh-logs client half — a right-sidebar tab that tails the global log.
//
// The Host captures every `console` line into a ring buffer and serves it from
// `/dsh-logs/tail?since=<seq>`; this panel polls once a second, keeps its own
// copy, and does all filtering locally, so pausing costs nothing (the Host keeps
// recording, the view simply stops advancing).
window.__ModuleLoader__.load({
	id: "dsh-logs",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		var react = require("react");
		var h = react.createElement;

		const name = "logs-client";
		// `sidebarRightTabs` registers the page type, `sidebarRight` opens it.
		const inject = ["slots", "sidebarRightTabs"];
		const KIND = "dsh-logs";
		const TAB_ID = "dsh-logs/tail";
		const TAIL_URL = "/dsh-logs/tail";
		const INFO_URL = "/dsh-logs/info";
		const CLEAR_URL = "/dsh-logs/clear";
		const MAX_LINES = 10000;
		// 屏幕上最多渲染这么多行：DOM 节点数比数组本身贵得多。
		const RENDER_LINES = 600;
		const LEVELS = ["debug", "info", "warn", "error"];

		const CSS = `
.lg-root{position:absolute;inset:0;display:flex;flex-direction:column;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:12px}
.lg-bar{display:flex;gap:6px;align-items:center;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap;flex:0 0 auto}
.lg-btn{appearance:none;font:inherit;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:7px;padding:4px 10px;font-size:11px;line-height:1.5;white-space:nowrap;transition:background .12s ease}
.lg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.lg-btn:disabled{opacity:.45;cursor:default}
.lg-btn.is-on{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-bg-base)}
.lg-input{flex:1;min-width:90px;height:26px;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);border-radius:7px;padding:0 8px;font:inherit;font-size:11px}
.lg-input:focus-visible{outline:none;border-color:var(--dsw-alias-brand-primary)}
.lg-select{height:26px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);border-radius:7px;padding:0 6px;font:inherit;font-size:11px}
.lg-list{flex:1;min-height:0;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.6;padding:4px 0 10px}
.lg-line{display:flex;gap:8px;padding:0 10px;white-space:pre-wrap;word-break:break-word;border-left:2px solid transparent}
.lg-line:hover{background:var(--dsw-alias-interactive-bg-hover)}
.lg-t{flex:0 0 auto;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.lg-src{flex:0 0 auto;color:var(--dsw-alias-brand-primary);max-width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lg-txt{flex:1;min-width:0;color:var(--dsw-alias-label-secondary)}
.lg-line.is-warn{border-left-color:var(--dsw-alias-state-warn-primary)}
.lg-line.is-warn .lg-txt{color:var(--dsw-alias-state-warn-primary)}
.lg-line.is-error{border-left-color:var(--dsw-alias-state-error-primary)}
.lg-line.is-error .lg-txt{color:var(--dsw-alias-state-error-primary)}
.lg-line.is-debug .lg-txt{color:var(--dsw-alias-label-tertiary)}
.lg-foot{flex:0 0 auto;display:flex;gap:10px;align-items:center;padding:4px 10px;border-top:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-tertiary)}
.lg-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.lg-dot.is-live{background:var(--dsw-alias-state-success-primary)}
.lg-empty{padding:16px;color:var(--dsw-alias-label-tertiary);font-size:12px}
.lg-set{display:flex;flex-direction:column;gap:8px}
.lg-set-row{display:flex;align-items:center;gap:10px}
.lg-set-label{font-size:13px;color:var(--dsw-alias-label-primary);min-width:96px}
.lg-set-select{height:30px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);border-radius:8px;padding:0 8px;font:inherit;font-size:13px}
.lg-set-note{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-word}
.lg-set-actions{display:flex;gap:8px}
.lg-set-files{font-size:11px;line-height:1.7;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
`;

		function logsDefinition() {
			return {
				id: TAB_ID,
				kind: KIND,
				keepMounted: true,
				priority: "extension",
				title: () => "日志",
				guide: [{
					id: "dsh-logs",
					order: 260,
					title: () => "日志",
					description: () => "全局日志实时查看（类似 journalctl -f）",
				}],
			};
		}

		const stamp = (at) => {
			const date = new Date(at);
			const pad = (value, width) => String(value).padStart(width ?? 2, "0");
			return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
		};

		function LogsTab() {
			const [lines, setLines] = react.useState([]);
			const [follow, setFollow] = react.useState(true);
			const [paused, setPaused] = react.useState(false);
			const [level, setLevel] = react.useState("debug");
			const [source, setSource] = react.useState("");
			const [query, setQuery] = react.useState("");
			const [info, setInfo] = react.useState(null);
			const [clearing, setClearing] = react.useState(false);
			const [copied, setCopied] = react.useState(false);
			const [rawMode, setRawMode] = react.useState(false);

			const sinceRef = react.useRef(0);
			// Host 的启动时间：插件重载/进程重启后它会变，seq 也会从头开始，
			// 这时继续用旧的 since 会永远拉不到新行（面板"卡住"就是这个原因）。
			const epochRef = react.useRef(0);
			const listRef = react.useRef(null);
			const pausedRef = react.useRef(false);
			pausedRef.current = paused;
			const followRef = react.useRef(true);
			followRef.current = follow;

			const pull = react.useCallback((full) => {
				if (pausedRef.current) return;
				const request = (reset) => {
					const since = reset === true ? 0 : sinceRef.current;
					return fetch(`${TAIL_URL}?since=${since}&limit=2000`, { credentials: "same-origin" })
						.then((res) => res.json())
						.then((data) => {
							if (data === null || data.ok !== true || !Array.isArray(data.lines)) return false;
							// Host 重启过（epoch 变了）或 seq 倒退了：丢掉本地副本，从头发一遍。
							const restarted = (typeof data.epoch === "number" && epochRef.current !== 0 && data.epoch !== epochRef.current)
								|| (typeof data.seq === "number" && data.seq < sinceRef.current);
							if (restarted) {
								epochRef.current = typeof data.epoch === "number" ? data.epoch : 0;
								sinceRef.current = 0;
								setLines([]);
								if (reset !== true) return request(true);
								return false;
							}
							if (typeof data.epoch === "number") epochRef.current = data.epoch;
							if (data.lines.length === 0) return false;
							const last = data.lines[data.lines.length - 1];
							if (typeof last.seq === "number") sinceRef.current = last.seq;
							setLines((previous) => {
								const merged = reset === true ? data.lines : previous.concat(data.lines);
								return merged.length > MAX_LINES ? merged.slice(-MAX_LINES) : merged;
							});
							return true;
						})
						.catch(() => false);
				};
				return request(full === true);
			}, []);

			const toggleRaw = () => {
				const next = !rawMode;
				setRawMode(next);
				fetch("/dsh-logs/raw", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ on: next }),
				}).catch(() => {});
			};

			const pullInfo = react.useCallback(() => {
				fetch(INFO_URL, { credentials: "same-origin" })
					.then((res) => res.json())
					.then((data) => { if (data !== null && data.ok === true) setInfo(data); })
					.catch(() => {});
			}, []);

			const lastGrowRef = react.useRef(0);
			const lastGrowAtRef = react.useRef(Date.now());
			const lineCountRef = react.useRef(0);
			lineCountRef.current = lines.length;

			react.useEffect(() => {
				void pull();
				pullInfo();
				const timer = setInterval(() => { void pull(false); }, 1000);
				const slow = setInterval(pullInfo, 5000);
				// 兜底自愈：15 秒没长过一行就整份重拉，避免任何一次状态错位让视图永久卡住。
				const watchdog = setInterval(() => {
					if (pausedRef.current) return;
					if (lineCountRef.current !== lastGrowRef.current) {
						lastGrowRef.current = lineCountRef.current;
						lastGrowAtRef.current = Date.now();
						return;
					}
					if (Date.now() - lastGrowAtRef.current > 15000) {
						lastGrowAtRef.current = Date.now();
						void pull(true);
					}
				}, 3000);
				return () => { clearInterval(timer); clearInterval(slow); clearInterval(watchdog); };
			}, [pull, pullInfo]);

			// Follow the tail: only scroll when the reader has not scrolled up.
			const visible = react.useMemo(() => {
				const rank = { debug: 0, info: 1, warn: 2, error: 3 };
				const min = rank[level] ?? 0;
				const needle = query.trim().toLowerCase();
				const minLevel = rawMode ? 0 : min;
				return lines.filter((line) => {
					if ((rank[line.level] ?? 1) < minLevel) return false;
					if (source.length > 0 && line.source !== source) return false;
					if (needle.length > 0 && !line.text.toLowerCase().includes(needle) && !line.source.toLowerCase().includes(needle)) return false;
					return true;
				});
			}, [lines, level, source, query, rawMode]);

			// 显示窗口：跟随时就取尾部；往上翻时保留一个滑动窗口，避免一次渲染上万节点。
			const shown = react.useMemo(() => (visible.length > RENDER_LINES ? visible.slice(-RENDER_LINES) : visible), [visible]);
			const hidden = visible.length - shown.length;

			react.useEffect(() => {
				if (!follow) return;
				const box = listRef.current;
				if (box !== null) box.scrollTop = box.scrollHeight;
			}, [shown, follow]);

			const clear = () => {
				setClearing(true);
				fetch(CLEAR_URL, { method: "POST", credentials: "same-origin" })
					.then(() => { sinceRef.current = 0; setLines([]); pullInfo(); })
					.catch(() => {})
					.finally(() => setClearing(false));
			};

			const copy = () => {
				const text = shown.map((line) => `${stamp(line.at)} ${line.source.length > 0 ? `[${line.source}] ` : ""}${rawMode ? (line.raw ?? line.text) : line.text}`).join("\n");
				const done = () => { setCopied(true); setTimeout(() => setCopied(false), 1200); };
				if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === "function") {
					navigator.clipboard.writeText(text).then(done, done);
					return;
				}
				const area = document.createElement("textarea");
				area.value = text;
				document.body.appendChild(area);
				area.select();
				try { document.execCommand("copy"); } catch (error) { /* clipboard blocked */ }
				area.remove();
				done();
			};

			const sources = info === null || !Array.isArray(info.sources) ? [] : info.sources;

			return h("div", { className: "lg-root" },
				h("style", { "data-plugin-css": "dsh-logs", dangerouslySetInnerHTML: { __html: CSS } }),
				h("div", { className: "lg-bar" },
					h("select", {
						className: "lg-select", value: level, title: "最低级别",
						onChange: (event) => setLevel(event.target.value),
					}, LEVELS.map((item) => h("option", { key: item, value: item }, item))),
					h("select", {
						className: "lg-select", value: source, title: "来源（插件）",
						onChange: (event) => setSource(event.target.value),
					},
						h("option", { value: "" }, "全部来源"),
						sources.map((item) => h("option", { key: item.source, value: item.source }, `${item.source} (${item.count})`))),
					h("input", {
						className: "lg-input", value: query, placeholder: "过滤文字…", spellCheck: false,
						onChange: (event) => setQuery(event.target.value),
					}),
					h("button", {
						className: "lg-btn" + (paused ? " is-on" : ""), type: "button",
						onClick: () => setPaused((value) => !value),
						title: paused ? "继续接收" : "暂停（Host 仍在记录）",
					}, paused ? "已暂停" : "暂停"),
					h("button", {
						className: "lg-btn" + (follow ? " is-on" : ""), type: "button",
						onClick: () => setFollow((value) => !value),
						title: "自动滚到底部",
					}, "跟随"),
					h("button", {
						className: "lg-btn" + (rawMode ? " is-on" : ""), type: "button", onClick: toggleRaw,
						title: "原始模式：不摘要、连 debug/良性噪音也显示，缓冲扩到 20000 条",
					}, "原始"),
					h("button", { className: "lg-btn", type: "button", onClick: copy, title: "复制当前过滤后的日志" }, copied ? "已复制" : "复制"),
					h("button", { className: "lg-btn", type: "button", disabled: clearing, onClick: clear, title: "清空 Host 的环形缓冲" }, clearing ? "清空中…" : "清空")),
				h("div", { ref: listRef, className: "lg-list" },
					hidden > 0
						? h("div", { className: "lg-empty", style: { padding: "4px 10px" } }, `上面还有 ${hidden} 行未渲染（完整历史见磁盘文件）`)
						: null,
					visible.length === 0
						? h("div", { className: "lg-empty" }, "还没有日志。DSH 与所有插件的 console 输出会实时出现在这里。")
						: shown.map((line) => h("div", {
							key: line.seq,
							className: "lg-line" + (line.level === "error" ? " is-error" : line.level === "warn" ? " is-warn" : line.level === "debug" ? " is-debug" : ""),
						},
							h("span", { className: "lg-t" }, stamp(line.at)),
							line.source.length > 0 ? h("span", { className: "lg-src" }, line.source) : null,
							h("span", { className: "lg-txt" }, rawMode ? (line.raw ?? line.text) : line.text)))),
				h("div", { className: "lg-foot" },
					h("span", { className: "lg-dot" + (paused ? "" : " is-live") }),
					h("span", null, paused ? "已暂停（仍在后台记录）" : "实时"),
					h("span", null, `${visible.length} / ${lines.length} 条`),
					info === null ? null : h("span", null, `缓冲 ${info.kept} 条${info.dropped > 0 ? ` · 已丢弃 ${info.dropped} 条（环形上限 5000）` : ""}`),
					info === null || info.dropped === 0 ? null : h("span", { style: { color: "var(--dsw-alias-state-warn-primary)" } }, "早期的行已滑出内存窗口"),
					info === null || typeof info.file !== "string" ? null : h("span", {
						title: `${info.files?.length ?? 0} 个文件，共 ${Math.round((info.totalBytes ?? 0) / 1024 / 1024 * 10) / 10}MB`,
					}, `磁盘 ${info.retention === "never" || info.retention === "manual" ? "不自动删" : "自动清理"} · ${Math.round((info.totalBytes ?? 0) / 1024)}KB`),
					h("span", { style: { marginLeft: "auto" } }, "上滑可回看，滑到底自动跟随")));
		}

		/**
		 * Forward this browser half's console output and uncaught errors to the Host.
		 * Client-side failures only ever show up in the browser devtools, which is
		 * exactly the place someone reading this panel is not looking.
		 */
		function installClientLogForwarding() {
			if (typeof window === "undefined") return () => {};
			const queue = [];
			let flushing = false;
			const flush = () => {
				if (flushing || queue.length === 0) return;
				flushing = true;
				const batch = queue.splice(0, 100);
				fetch("/dsh-logs/append", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ lines: batch }),
				})
					.catch(() => {})
					.finally(() => { flushing = false; });
			};
			const send = (level, text) => {
				if (queue.length > 400) return;
				queue.push({ level, text: String(text).slice(0, 2000) });
				setTimeout(flush, 250);
			};
			const render = (args) => args.map((item) => {
				if (typeof item === "string") return item;
				if (item instanceof Error) return item.stack ?? `${item.name}: ${item.message}`;
				try { return JSON.stringify(item); } catch (e) { return String(item); }
			}).join(" ");

			const restores = [];
			for (const level of ["log", "info", "warn", "error"]) {
				const original = console[level];
				if (typeof original !== "function") continue;
				console[level] = (...args) => {
					try { send(level === "warn" ? "warn" : level === "error" ? "error" : "info", render(args)); } catch (e) {}
					return original.apply(console, args);
				};
				restores.push(() => { console[level] = original; });
			}
			const onError = (event) => {
				send("error", `[uncaught] ${event.message ?? ""} @ ${event.filename ?? "?"}:${event.lineno ?? 0}`);
			};
			const onRejection = (event) => {
				const reason = event.reason;
				send("error", `[unhandled] ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
			};
			window.addEventListener("error", onError);
			window.addEventListener("unhandledrejection", onRejection);
			return () => {
				for (const undo of restores) { try { undo(); } catch (e) {} }
				window.removeEventListener("error", onError);
				window.removeEventListener("unhandledrejection", onRejection);
			};
		}

		const RETENTION_LABELS = {
			day: "保留 1 天",
			week: "保留 1 周（默认）",
			month: "保留 1 个月",
			never: "永不删除",
			manual: "手动清理",
		};

		/** 设置页里的「日志」一节：留存策略、磁盘占用、立即清理。 */
		function LogsSettings() {
			const [info, setInfo] = react.useState(null);
			const [busy, setBusy] = react.useState("");
			const [note, setNote] = react.useState("");

			const refresh = react.useCallback(() => {
				fetch("/dsh-logs/info", { credentials: "same-origin" })
					.then((response) => response.json())
					.then((data) => { if (data !== null && data.ok === true) setInfo(data) })
					.catch(() => {});
			}, []);

			react.useEffect(() => {
				refresh();
				const timer = setInterval(refresh, 5000);
				return () => clearInterval(timer);
			}, [refresh]);

			const choose = (value) => {
				setBusy("save");
				fetch("/dsh-logs/retention", {
					method: "POST",
					credentials: "same-origin",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ retention: value }),
				})
					.then((response) => response.json())
					.then((data) => {
						setNote(data?.ok === true ? `已保存：${RETENTION_LABELS[value] ?? value}${data.removed > 0 ? `，清理了 ${data.removed} 个文件` : ""}` : `保存失败：${data?.error ?? ""}`);
						refresh();
					})
					.catch(() => setNote("保存失败"))
					.finally(() => setBusy(""));
			};

			const prune = () => {
				setBusy("prune");
				fetch("/dsh-logs/prune", { method: "POST", credentials: "same-origin" })
					.then((response) => response.json())
					.then((data) => {
						setNote(data?.ok === true ? `已清理 ${data.removed} 个过期文件` : "清理失败");
						refresh();
					})
					.catch(() => setNote("清理失败"))
					.finally(() => setBusy(""));
			};

			const total = info === null ? 0 : Number(info.totalBytes ?? 0);
			const files = info === null || !Array.isArray(info.files) ? [] : info.files;

			return h("div", { className: "lg-set" },
				h("div", { className: "lg-set-row" },
					h("span", { className: "lg-set-label" }, "磁盘日志保留"),
					h("select", {
						className: "lg-set-select",
						value: info !== null && typeof info.retention === "string" ? info.retention : "week",
						disabled: busy !== "",
						onChange: (event) => choose(event.target.value),
					}, ["day", "week", "month", "never", "manual"].map((value) => h("option", { key: value, value }, RETENTION_LABELS[value])))),
				h("div", { className: "lg-set-note" },
					`当前目录 ${info === null ? "…" : info.file} · 共 ${files.length} 个文件 ${Math.round(total / 1024)}KB`),
				h("div", { className: "lg-set-note" },
					"文件按本地日期切分（dsh-logs-YYYY-MM-DD.log）；启动时和每小时按策略清理过期文件。"),
				h("div", { className: "lg-set-actions" },
					h("button", { className: "lg-btn", type: "button", disabled: busy !== "", onClick: prune }, busy === "prune" ? "清理中…" : "清理已过期"),
					h("button", { className: "lg-btn", type: "button", disabled: busy !== "", onClick: refresh }, "刷新")),
				note.length > 0 ? h("div", { className: "lg-set-note" }, note) : null,
				files.length > 0
					? h("div", { className: "lg-set-files" }, files.slice(0, 8).map((file) => h("div", { key: file.name }, `${file.name} · ${Math.round(file.size / 1024)}KB`)))
					: null);
		}

		function apply(ctx) {
			ctx.effect(() => installClientLogForwarding(), "logs: client capture");
			ctx.effect(() => {
				const tabs = ctx.sidebarRightTabs;
				if (tabs === undefined || typeof tabs.register !== "function") {
					console.error("[logs] sidebarRightTabs is unavailable");
					return () => {};
				}
				return tabs.register(logsDefinition());
			}, "logs: page type");

			ctx.inject(["slots"], (scope) => {
				if (!scope || !scope.slots || typeof scope.slots.register !== "function") return;
				// 设置页里也放一份，免得只在日志面板里找得到。
				scope.slots.inject("settings.section", () => scope.slots.register(
					{ name: "settings.section", id: "dsh-logs", order: 62, label: () => "日志" },
					() => h(LogsSettings)
				));
				scope.slots.inject("sidebar.right.pane.tab", () => scope.slots.register(
					{ name: "sidebar.right.pane.tab", key: TAB_ID },
					() => h(LogsTab)));
			});
		}

		exports.name = name;
		exports.inject = inject;
		exports.apply = apply;
		exports.__test = { LogsTab, logsDefinition };
		return module.exports;
	},
});
