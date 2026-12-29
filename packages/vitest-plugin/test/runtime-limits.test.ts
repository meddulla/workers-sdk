import dedent from "ts-dedent";
import { test, vitestConfig } from "./helpers";

// Retains 128 MiB on `/allocate`: over the 64 MiB limit used below, but far
// below the limits V8 uses by default.
const ALLOCATING_WORKER_SCRIPT = dedent`
	const retained = [];
	let requests = 0;
	export default {
		fetch(request) {
			requests++;
			if (new URL(request.url).pathname === "/allocate") {
				for (let i = 0; i < 128; i++) {
					retained.push(new Uint8Array(1024 * 1024).fill(1));
				}
			}
			return new Response(String(requests));
		},
	};
`;

test("disallows dynamic code generation in user code while keeping snapshots working", async ({
	expect,
	seed,
	vitestRun,
}) => {
	await seed({
		"vitest.config.mts": vitestConfig(),
		"index.test.ts": dedent`
			import { expect, it } from "vitest";

			// Minimal valid Wasm module (magic header + version 1)
			const MINIMAL_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

			it("disallows eval, Function, and runtime Wasm compilation", async () => {
				expect(() => (0, eval)("1 + 1")).toThrow(EvalError);
				expect(() => Function("return 1 + 1")).toThrow(EvalError);
				expect(() => new Function("return 1 + 1")).toThrow(EvalError);
				expect(() => new WebAssembly.Module(MINIMAL_WASM)).toThrow(
					WebAssembly.CompileError
				);
				await expect(WebAssembly.compile(MINIMAL_WASM)).rejects.toThrow(
					WebAssembly.CompileError
				);
			});

			it("still allows Vitest snapshots", () => {
				expect({ ok: true }).toMatchSnapshot();
			});
		`,
	});

	// First run writes the snapshot; second run reads and evaluates it via `@vitest/snapshot`
	let result = await vitestRun();
	expect(await result.exitCode).toBe(0);
	expect(result.stdout).toMatch("Snapshots  1 written");

	result = await vitestRun();
	expect(await result.exitCode).toBe(0);
	expect(result.stdout).toMatch("2 passed");
});

test("enforces `unsafeMemoryMb` on an auxiliary Worker", async ({
	expect,
	seed,
	vitestRun,
}) => {
	await seed({
		"vitest.config.mts": vitestConfig({
			miniflare: {
				compatibilityDate: "2025-12-02",
				compatibilityFlags: ["nodejs_compat"],
				serviceBindings: {
					AUX: "aux",
				},
				workers: [
					{
						name: "aux",
						modules: true,
						compatibilityDate: "2025-12-02",
						script: ALLOCATING_WORKER_SCRIPT,
						unsafeMemoryMb: 64,
					},
				],
			},
		}),
		"index.test.ts": dedent`
			import { env } from "cloudflare:test";
			import { expect, it, vi } from "vitest";

			it("restarts the auxiliary Worker when it exceeds unsafeMemoryMb", async () => {
				const count = async () =>
					(await env.AUX.fetch("http://localhost/")).text();

				expect(await count()).toBe("1");

				try {
					const res = await env.AUX.fetch("http://localhost/allocate");
					await res.text();
				} catch {
					// Isolate termination may abort the in-flight request
				}

				await vi.waitFor(async () => expect(await count()).toBe("1"));
			});
		`,
	});

	const result = await vitestRun();
	expect(await result.exitCode).toBe(0);
	expect(result.stdout).toMatch("1 passed");
});

test("enforces `unsafeLoaderMemoryMb` on dynamically loaded Workers", async ({
	expect,
	seed,
	vitestRun,
}) => {
	await seed({
		"vitest.config.mts": vitestConfig({
			miniflare: {
				compatibilityDate: "2025-12-02",
				compatibilityFlags: ["nodejs_compat"],
				workerLoaders: {
					LOADER: {},
				},
				unsafeLoaderMemoryMb: 64,
			},
		}),
		"index.test.ts": dedent`
			import { env } from "cloudflare:test";
			import { expect, it, vi } from "vitest";

			const LOADED_SCRIPT = ${JSON.stringify(ALLOCATING_WORKER_SCRIPT)};

			it("unloads a dynamic Worker that exceeds unsafeLoaderMemoryMb", async () => {
				const fetchLoaded = async (pathname: string) => {
					const worker = env.LOADER.get("counter", () => ({
						compatibilityDate: "2025-12-02",
						mainModule: "index.js",
						modules: { "index.js": LOADED_SCRIPT },
					}));
					const res = await worker.getEntrypoint().fetch(\`http://localhost\${pathname}\`);
					return res.text();
				};

				expect(await fetchLoaded("/")).toBe("1");

				try {
					await fetchLoaded("/allocate");
				} catch {
					// Unloading the dynamic Worker may abort the in-flight request
				}

				await vi.waitFor(async () => expect(await fetchLoaded("/")).toBe("1"));
			});
		`,
	});

	const result = await vitestRun();
	expect(await result.exitCode).toBe(0);
	expect(result.stdout).toMatch("1 passed");
});

test("enforces `unsafeMemoryMb` on the main Worker", async ({
	expect,
	seed,
	vitestRun,
}) => {
	await seed({
		"vitest.config.mts": vitestConfig({
			miniflare: {
				compatibilityDate: "2025-12-02",
				compatibilityFlags: ["nodejs_compat"],
				unsafeMemoryMb: 64,
			},
		}),
		"index.test.ts": dedent`
			import { it } from "vitest";

			const retained: Uint8Array[] = [];

			it("exceeds unsafeMemoryMb", async () => {
				for (let i = 0; i < 128; i++) {
					retained.push(new Uint8Array(1024 * 1024).fill(1));
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
			});
		`,
	});

	const result = await vitestRun();
	expect(await result.exitCode).not.toBe(0);
	expect(result.stderr).toContain(
		"Terminating Worker isolate due to memory pressure"
	);
});
