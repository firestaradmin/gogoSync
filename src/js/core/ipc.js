/**
 * ipc.js — gogoSync 统一 Tauri IPC 封装与错误归一化（G-01 / G-13）
 *
 * - 统一处理桌面环境检测、命令调用、事件订阅（支持 AbortSignal）与超时；
 * - 兼容后端纯字符串错误与结构化 KitError({ code, message, retryable })；
 * - 归一化后的 IpcError 覆写 toString() 返回纯净用户文案，保证既有 String(error) 展示无缝兼容。
 */

const KNOWN_ERROR_CODES = new Set([
  "Busy",
  "Cancelled",
  "Conflict",
  "Unsupported",
  "InvalidInput",
  "NotFound",
  "PermissionDenied",
  "CredentialUnavailable",
  "Io",
  "Internal",
  "Unavailable",
  "Timeout",
  "Unknown",
]);

const PREFIX_CODE_RE = /^\[([A-Za-z][A-Za-z0-9_]*)\]\s*(.*)$/s;

export class IpcError extends Error {
  /**
   * @param {{ code?: string, message?: string, retryable?: boolean, raw?: unknown }} [opts]
   */
  constructor({ code = "Unknown", message = "操作失败", retryable = false, raw = null } = {}) {
    const safeMessage = String(message || "操作失败");
    super(safeMessage);
    this.name = "IpcError";
    this.code = KNOWN_ERROR_CODES.has(code) ? code : "Unknown";
    this.retryable = Boolean(retryable);
    this.raw = raw;
  }

  toString() {
    return this.message;
  }
}

function tryParseJsonError(text) {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && typeof parsed.message === "string") {
      return parsed;
    }
  } catch {
    // Plain text containing braces; treat as regular message.
  }
  return null;
}

/**
 * 将后端/前端异常归一化为结构化 IpcError({ code, message, retryable })。
 * 兼容：
 * - 结构化 KitError 对象 `{ code, message, retryable }`
 * - JSON 序列化的 KitError 字符串
 * - `Display` 格式字符串 `"[Busy] ..."`
 * - 普通字符串或 Error 实例
 */
export function normalizeIpcError(raw, fallbackMessage = "操作失败") {
  if (raw instanceof IpcError) return raw;

  if (raw && typeof raw === "object") {
    if (typeof raw.message === "string" && raw.message.length > 0) {
      const code = typeof raw.code === "string" ? raw.code : "Unknown";
      const retryable = typeof raw.retryable === "boolean"
        ? raw.retryable
        : code === "Busy" || code === "Timeout";
      // 若 Error.message 本身是 "[Code] msg" 或 JSON KitError，进一步解包
      if (code === "Unknown") {
        const nested = tryParseJsonError(raw.message);
        if (nested) {
          return new IpcError({
            code: nested.code,
            message: nested.message || fallbackMessage,
            retryable: Boolean(nested.retryable),
            raw,
          });
        }
        const prefixed = PREFIX_CODE_RE.exec(raw.message);
        if (prefixed && KNOWN_ERROR_CODES.has(prefixed[1])) {
          return new IpcError({
            code: prefixed[1],
            message: prefixed[2].trim() || fallbackMessage,
            retryable: prefixed[1] === "Busy" || prefixed[1] === "Timeout",
            raw,
          });
        }
      }
      return new IpcError({ code, message: raw.message, retryable, raw });
    }
    if (typeof raw.error === "string" && raw.error.length > 0) {
      return normalizeIpcError(raw.error, fallbackMessage);
    }
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return new IpcError({ code: "Unknown", message: fallbackMessage, retryable: false, raw });
    }
    const parsed = tryParseJsonError(trimmed);
    if (parsed) {
      return new IpcError({
        code: typeof parsed.code === "string" ? parsed.code : "Unknown",
        message: parsed.message || fallbackMessage,
        retryable: Boolean(parsed.retryable),
        raw,
      });
    }
    const prefixed = PREFIX_CODE_RE.exec(trimmed);
    if (prefixed && KNOWN_ERROR_CODES.has(prefixed[1])) {
      const code = prefixed[1];
      return new IpcError({
        code,
        message: prefixed[2].trim() || fallbackMessage,
        retryable: code === "Busy" || code === "Timeout",
        raw,
      });
    }
    return new IpcError({ code: "Unknown", message: trimmed, retryable: false, raw });
  }

  return new IpcError({
    code: "Unknown",
    message: raw == null ? fallbackMessage : String(raw) || fallbackMessage,
    retryable: false,
    raw,
  });
}

/** 提取面向用户的错误文本（兼容字符串、Error 与 KitError）。 */
export function formatIpcError(raw, fallbackMessage = "操作失败") {
  return normalizeIpcError(raw, fallbackMessage).message;
}

function getTauri(runtime) {
  if (runtime !== undefined) return runtime;
  return typeof window !== "undefined" ? window.__TAURI__ ?? null : null;
}

/** 创建可注入运行时对象的 IPC 客户端（便于单元测试与浏览器降级）。 */
export function createIpcClient({ getRuntime = () => getTauri() } = {}) {
  function isDesktop() {
    return typeof getRuntime()?.core?.invoke === "function";
  }

  async function invoke(command, args, { timeoutMs = 0 } = {}) {
    const fn = getRuntime()?.core?.invoke;
    if (typeof fn !== "function") {
      throw new IpcError({
        code: "Unavailable",
        message: "桌面运行环境不可用",
        retryable: false,
      });
    }

    let timer = null;
    const call = Promise.resolve().then(() => fn(command, args));
    try {
      if (timeoutMs > 0) {
        return await Promise.race([
          call,
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              reject(new IpcError({
                code: "Timeout",
                message: `命令 ${command} 执行超时`,
                retryable: true,
              }));
            }, timeoutMs);
          }),
        ]);
      }
      return await call;
    } catch (error) {
      throw normalizeIpcError(error);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async function listen(eventName, handler, { signal } = {}) {
    if (signal?.aborted) return () => {};
    const listenFn = getRuntime()?.event?.listen;
    if (typeof listenFn !== "function") return () => {};

    let stopped = false;
    let unlisten = null;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (typeof unlisten === "function") {
        try {
          unlisten();
        } catch {
          // Ignore teardown errors on closed window
        }
        unlisten = null;
      }
    };

    if (signal) {
      signal.addEventListener("abort", stop, { once: true });
    }

    try {
      const handle = await listenFn(eventName, handler);
      if (stopped || signal?.aborted) {
        if (typeof handle === "function") handle();
        return () => {};
      }
      unlisten = handle;
      return () => {
        signal?.removeEventListener?.("abort", stop);
        stop();
      };
    } catch (error) {
      signal?.removeEventListener?.("abort", stop);
      throw normalizeIpcError(error);
    }
  }

  async function emitTo(target, eventName, payload) {
    const emitFn = getRuntime()?.event?.emitTo;
    if (typeof emitFn !== "function") return;
    try {
      await emitFn(target, eventName, payload);
    } catch (error) {
      throw normalizeIpcError(error);
    }
  }

  function convertFileSrc(path) {
    const fn = getRuntime()?.core?.convertFileSrc;
    if (typeof fn === "function") return fn(path);
    return `asset://localhost/${encodeURIComponent(path).replace(/%2F/g, "/")}`;
  }

  return {
    isDesktop,
    invoke,
    listen,
    emitTo,
    convertFileSrc,
    normalizeError: normalizeIpcError,
    formatError: formatIpcError,
  };
}

export const ipc = createIpcClient();
export const invoke = (command, args, options) => ipc.invoke(command, args, options);
export const listen = (eventName, handler, options) => ipc.listen(eventName, handler, options);
export const isDesktop = () => ipc.isDesktop();
