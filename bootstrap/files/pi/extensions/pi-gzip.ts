/**
 * Compress model request bodies on the way out, so a relay that reads a large body slowly
 * sends the first token sooner.
 *
 * Encoding policy, per endpoint (a provider's baseUrl):
 * - `compat.gzip: false` opts out everywhere (wins over everything).
 * - `compat.encoding: "gzip" | "br" | "zstd"` opts in explicitly for any host.
 *   Aliases: brotli, zstandard. Unrecognized values fall back to gzip.
 * - Verified hosts default to gzip; loopback and every other host stay plain unless
 *   explicitly opted in.
 *
 * Supported request decoders: Anthropic Messages, Google Generative AI, xAI, TypeSafe
 * System One, DeepInfra, OpenCode gateway, LiteLLM, new-api, vLLM (current frontends),
 * SGLang (with SGLANG_ENABLE_REQUEST_DECOMPRESSION=1, zstd). Stock Ollama and llama.cpp
 * servers do not decode compressed request bodies.
 *
 * Env: PI_GZIP=0 off; PI_GZIP_MIN_BYTES (default 16384); PI_GZIP_DEBUG=1 logs to stderr.
 * A 415 or a body-decode 400 retries once uncompressed and latches the endpoint plain
 * for an hour.
 *
 * Self-check: bun test tests/pi-gzip.test.ts
 */

import * as zlib from "node:zlib";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Encoding = "gzip" | "br" | "zstd";

/** Only the two compat keys this extension reads; models.json keeps its other keys. */
export interface GzipCompat {
	gzip?: unknown;
	encoding?: unknown;
}

/** A registry model, structurally: everything else about it is ignored here. */
export interface EncodableModel {
	baseUrl?: string | undefined;
	compat?: unknown;
}

/** One provider baseUrl that may receive compressed request bodies. */
export interface EndpointPolicy {
	origin: string;
	basePath: string;
	encoding: Encoding;
}

export interface HookState {
	off: boolean;
	minBytes: number;
	debug: boolean;
	policies: EndpointPolicy[];
	/** origin -> epoch ms until which that origin is latched plain. */
	latches: Map<string, number>;
	warn?: (message: string) => void;
}

export const DEFAULT_MIN_BYTES = 16 * 1024;
export const REJECTION_TTL_MS = 60 * 60 * 1000;

/** Hosts (and their subdomains) verified to decode compressed request bodies. */
export const VERIFIED_DOMAINS: readonly string[] = [
	"api.anthropic.com",
	"generativelanguage.googleapis.com",
	"api.x.ai",
	"api.typesafe.ai",
	"api.deepinfra.com",
	"opencode.ai",
];

const ALIASES: Record<string, Encoding> = {
	gzip: "gzip",
	br: "br",
	brotli: "br",
	zstd: "zstd",
	zstandard: "zstd",
};

function zstdAvailable(): boolean {
	const z = zlib as typeof zlib & {
		zstdCompress?: unknown;
		zstdCompressSync?: unknown;
	};
	return typeof z.zstdCompress === "function" || typeof z.zstdCompressSync === "function";
}

/** Missing, unknown, empty and non-string values fall back to gzip; zstd needs the runtime compressor. */
export function normalizeEncoding(value: unknown): Encoding {
	const named = typeof value === "string" ? ALIASES[value.trim().toLowerCase()] : undefined;
	if (named === "zstd" && !zstdAvailable()) return "gzip";
	return named ?? "gzip";
}

/** Explicit compat setting: null = forced off, undefined = not specified, else the encoding. */
export function explicitEncoding(compat: unknown): Encoding | null | undefined {
	const keys = (compat ?? {}) as GzipCompat;
	// gzip:false wins over encoding: the provider asked for no compression at all.
	if (keys.gzip === false) return null;
	if (typeof keys.encoding === "string" && keys.encoding.trim() !== "") {
		return normalizeEncoding(keys.encoding);
	}
	return undefined;
}

export function isLoopbackHostname(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host === "::1" ||
		host === "0.0.0.0" ||
		/^127\./.test(host)
	);
}

export function isVerifiedHostname(
	hostname: string,
	verified: readonly string[] = VERIFIED_DOMAINS,
): boolean {
	const host = hostname.toLowerCase();
	return verified.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** The encoding one endpoint should use: explicit opt-in, verified default, or none. */
export function policyFor(
	compat: unknown,
	hostname: string,
	verified: readonly string[] = VERIFIED_DOMAINS,
): Encoding | null {
	const explicit = explicitEncoding(compat);
	if (explicit === null) return null;
	if (explicit !== undefined) return explicit;
	if (isLoopbackHostname(hostname)) return null;
	if (isVerifiedHostname(hostname, verified)) return "gzip";
	return null;
}

export function normalizeBasePath(pathname: string): string {
	const trimmed = pathname.replace(/\/+$/, "");
	return trimmed === "/" ? "" : trimmed;
}

export function buildPolicies(
	models: readonly EncodableModel[],
	verified: readonly string[] = VERIFIED_DOMAINS,
): EndpointPolicy[] {
	const byKey = new Map<string, EndpointPolicy & { explicit: boolean }>();
	for (const model of models) {
		if (!model.baseUrl) continue;
		let url: URL;
		try {
			url = new URL(model.baseUrl);
		} catch {
			continue;
		}
		const encoding = policyFor(model.compat, url.hostname, verified);
		if (encoding === null) continue;
		const explicit = explicitEncoding(model.compat) !== undefined;
		const basePath = normalizeBasePath(url.pathname);
		const key = `${url.origin}${basePath}`;
		const previous = byKey.get(key);
		// An explicit compat.encoding overrides an auto policy; first explicit wins.
		if (previous && (previous.explicit || !explicit)) continue;
		byKey.set(key, { origin: url.origin, basePath, encoding, explicit });
	}
	return [...byKey.values()].map(({ explicit: _explicit, ...policy }) => policy);
}

export function matchPolicy(
	url: URL,
	policies: readonly EndpointPolicy[],
): EndpointPolicy | undefined {
	let best: EndpointPolicy | undefined;
	for (const policy of policies) {
		if (policy.origin !== url.origin) continue;
		const path = url.pathname;
		if (
			policy.basePath !== "" &&
			path !== policy.basePath &&
			!path.startsWith(`${policy.basePath}/`)
		) {
			continue;
		}
		if (!best || policy.basePath.length > best.basePath.length) best = policy;
	}
	return best;
}

export function minBytes(env: Record<string, string | undefined>): number {
	const raw = env.PI_GZIP_MIN_BYTES;
	if (raw === undefined || raw.trim() === "") return DEFAULT_MIN_BYTES;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_MIN_BYTES;
}

export function stateFromModels(
	models: readonly EncodableModel[],
	env: Record<string, string | undefined> = process.env,
	verified: readonly string[] = VERIFIED_DOMAINS,
): HookState {
	return {
		off: env.PI_GZIP === "0",
		minBytes: minBytes(env),
		debug: env.PI_GZIP_DEBUG === "1",
		policies: buildPolicies(models, verified),
		latches: new Map(),
	};
}

export function compressBytes(bytes: Uint8Array, encoding: Encoding): Promise<Uint8Array> {
	const input = Buffer.from(bytes);
	return new Promise((resolve, reject) => {
		const done = (error: Error | null, output?: Buffer) => {
			if (error) reject(error);
			else resolve(output ?? Buffer.alloc(0));
		};
		if (encoding === "br") {
			zlib.brotliCompress(input, done);
			return;
		}
		if (encoding === "zstd") {
			const z = zlib as typeof zlib & {
				zstdCompress?: (
					buffer: Buffer,
					callback: (error: Error | null, output: Buffer) => void,
				) => void;
				zstdCompressSync?: (buffer: Buffer) => Buffer;
			};
			if (typeof z.zstdCompress === "function") {
				z.zstdCompress(input, (error: Error | null, output: Buffer) => done(error, output));
			} else if (typeof z.zstdCompressSync === "function") {
				try {
					resolve(z.zstdCompressSync(input));
				} catch (error) {
					reject(error);
				}
			} else {
				reject(new Error("zstd is unavailable in this runtime"));
			}
			return;
		}
		zlib.gzip(input, done);
	});
}

function isRequest(input: RequestInfo | URL): input is Request {
	return typeof Request !== "undefined" && input instanceof Request;
}

function requestUrl(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	return input instanceof URL ? input.href : input.url;
}

function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
	const method = init?.method ?? (isRequest(input) ? input.method : "GET");
	return method.toUpperCase();
}

function mergedHeaders(input: RequestInfo | URL, init: RequestInit | undefined): Headers {
	const headers = new Headers(isRequest(input) ? input.headers : undefined);
	if (init?.headers) {
		new Headers(init.headers).forEach((value, name) => headers.set(name, value));
	}
	return headers;
}

async function bodyText(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
): Promise<string | undefined> {
	if (typeof init?.body === "string") return init.body;
	if (init?.body !== undefined) return undefined;
	if (!isRequest(input)) return undefined;
	try {
		return await input.clone().text();
	} catch {
		return undefined;
	}
}

export interface RewriteResult {
	init: RequestInit;
	origin: string;
	endpoint: string;
	encoding: Encoding;
}

export async function rewriteRequest(
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	state: HookState,
	now = Date.now(),
): Promise<RewriteResult | undefined> {
	if (state.off) return undefined;
	if (requestMethod(input, init) !== "POST") return undefined;

	let url: URL;
	try {
		url = new URL(requestUrl(input));
	} catch {
		return undefined;
	}

	const policy = matchPolicy(url, state.policies);
	if (!policy) return undefined;
	if (isLatched(state, policy.origin, now)) return undefined;

	const headers = mergedHeaders(input, init);
	// Already encoded by the caller or an earlier interceptor: leave it alone.
	if (headers.has("content-encoding")) return undefined;
	const contentType = headers.get("content-type")?.toLowerCase() ?? "";
	if (!contentType.includes("json")) return undefined;

	const text = await bodyText(input, init);
	if (text === undefined) return undefined;
	const raw = new TextEncoder().encode(text);
	if (raw.byteLength < state.minBytes) return undefined;

	let body: Uint8Array;
	try {
		body = await compressBytes(raw, policy.encoding);
	} catch {
		return undefined;
	}
	// A compressed body that is not smaller is never worth sending.
	if (body.byteLength >= raw.byteLength) return undefined;

	headers.set("content-encoding", policy.encoding);
	// Stale once the body changes; let the HTTP stack recompute it.
	headers.delete("content-length");
	const next: RequestInit = { ...init, body, headers };
	if (state.debug) {
		console.error(`[pi-gzip] ${policy.encoding} ${raw.byteLength} -> ${body.byteLength} B ${url.href}`);
	}
	return {
		init: next,
		origin: policy.origin,
		endpoint: `${url.origin}${policy.basePath}`,
		encoding: policy.encoding,
	};
}

export function isLatched(
	state: Pick<HookState, "latches">,
	origin: string,
	now = Date.now(),
): boolean {
	const until = state.latches.get(origin);
	if (until === undefined) return false;
	if (until > now) return true;
	state.latches.delete(origin);
	return false;
}

/** Latch an origin plain; returns true when this call created a fresh latch. */
export function latchOrigin(
	state: Pick<HookState, "latches">,
	origin: string,
	now = Date.now(),
	ttl = REJECTION_TTL_MS,
): boolean {
	if (isLatched(state, origin, now)) return false;
	state.latches.set(origin, now + ttl);
	return true;
}

const REJECTION_PATTERNS: readonly RegExp[] = [
	/content[-_ ]?encoding/i,
	/decompress/i,
	/invalid (?:gzip|zstd|brotli|compressed|encoding|json|character)/i,
	/not valid json/i,
	/could not parse request body/i,
	/failed to parse/i,
	/unsupported (?:content|media|encoding)/i,
	/encoding (?:is )?not supported/i,
	/\b(?:gzip|x-gzip|zstd|brotli|deflate)\b/i,
];

/** Whether an HTTP error means the server refused the compressed body itself. */
export function isRejection(status: number, bodyText: string): boolean {
	if (status === 415) return true;
	if (status !== 400) return false;
	return REJECTION_PATTERNS.some((pattern) => pattern.test(bodyText));
}

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export async function fetchWithCompression(
	original: FetchFn,
	input: RequestInfo | URL,
	init: RequestInit | undefined,
	state: HookState,
	now = Date.now(),
): Promise<Response> {
	const planned = await rewriteRequest(input, init, state, now);
	if (!planned) return original(input, init);

	const compressed = await original(input, planned.init);
	if (compressed.status !== 400 && compressed.status !== 415) return compressed;
	if (compressed.status === 400) {
		let text = "";
		try {
			text = await compressed.clone().text();
		} catch {
			text = "";
		}
		if (!isRejection(400, text)) return compressed;
	}

	if (latchOrigin(state, planned.origin, now)) {
		state.warn?.(
			`pi-gzip: ${planned.origin} rejected ${planned.encoding} request encoding; sending uncompressed`,
		);
		if (state.debug) console.error(`[pi-gzip] latched ${planned.origin} plain (HTTP ${compressed.status})`);
	}
	try {
		await compressed.body?.cancel();
	} catch {
		// The response is being discarded before the uncompressed retry.
	}
	return original(input, init);
}

interface Holder {
	state: HookState;
	installed: boolean;
}

interface GlobalWithPiGzip {
	__piGzipState?: Holder;
}

function getHolder(): Holder {
	const global = globalThis as GlobalWithPiGzip;
	if (!global.__piGzipState) {
		global.__piGzipState = { state: stateFromModels([], process.env), installed: false };
	}
	return global.__piGzipState;
}

/** Process-wide, once: re-reading the holder per request keeps the map rebuild cheap and /reload-safe. */
export function installFetch(): void {
	const holder = getHolder();
	if (holder.installed) return;
	const original = globalThis.fetch as FetchFn & { piGzip?: boolean };
	const wrapped = ((input: RequestInfo | URL, init?: RequestInit) =>
		fetchWithCompression(original, input, init, holder.state)) as FetchFn & { piGzip?: boolean };
	wrapped.piGzip = true;
	globalThis.fetch = wrapped;
	holder.installed = true;
}

export function refreshState(ctx: Pick<ExtensionContext, "modelRegistry" | "ui">): HookState {
	const holder = getHolder();
	const next = stateFromModels(
		ctx.modelRegistry.getAll() as readonly EncodableModel[],
		process.env,
	);
	// Rejection latches outlive /reload and model switches.
	next.latches = holder.state.latches;
	next.warn = (message) => {
		try {
			ctx.ui.notify(message, "warning");
		} catch {
			console.error(message);
		}
	};
	holder.state = next;
	installFetch();
	if (next.debug) {
		console.error(
			`[pi-gzip] ${next.off ? "disabled" : `${next.policies.length} endpoints`}, min ${next.minBytes} B`,
		);
	}
	return next;
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => {
		refreshState(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		refreshState(ctx);
	});
}
