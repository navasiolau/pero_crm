import type { ApiAction } from "./api-contract";
import type { ContractRenderStage } from "./contract-render-status";
import type { ContractClaim } from "./contract-ports";
import { RendererHttpError, type RendererPhase } from "./renderer-client";

const classes = new Set(["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError",
  "DatabaseError", "PrismaClientKnownRequestError", "PrismaClientUnknownRequestError", "PrismaClientInitializationError",
  "PrismaClientValidationError", "PrismaClientRustPanicError"]);
const codes = new Set(("P1000 P1001 P1002 P1003 P1008 P1009 P1010 P1011 P1012 P1013 P1014 P1015 P1016 P1017 " +
  "P2000 P2001 P2002 P2003 P2004 P2005 P2006 P2007 P2008 P2009 P2010 P2011 P2012 P2013 P2014 P2015 P2016 P2017 P2018 P2019 " +
  "P2020 P2021 P2022 P2023 P2024 P2025 P2026 P2027 P2028 P2029 P2030 P2031 P2033 P2034 P2035 P2036 P2037 " +
  "EACCES EADDRINUSE EAI_AGAIN ECONNABORTED ECONNREFUSED ECONNRESET EEXIST EHOSTUNREACH EIO EMFILE ENOENT ENOMEM ENOSPC ENOTFOUND EPIPE ETIMEDOUT " +
  "ABORT_ERR ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE ERR_OUT_OF_RANGE ERR_STREAM_PREMATURE_CLOSE ERR_HTTP_HEADERS_SENT").split(" "));
const sqlStates = new Set(("08000 08001 08003 08004 08006 08007 08P01 22000 22001 22003 22007 22008 22012 22021 22023 " +
  "23000 23502 23503 23505 23514 25000 25P02 40001 40P01 42501 42601 42703 42704 42804 42883 42P01 42P07 " +
  "53300 53400 54000 55000 55P03 57014 57P01 57P02 57P03 58000 XX000").split(" "));
const staticFrames = [
  /^\/app\/(?:apps\/web\/)?\.next\/server\/(?:chunks\/[a-f0-9]+\.js|webpack-runtime\.js|app\/api\/(?:v1\/)?kp\/(?:\[\.\.\.path\]|\[\[\.\.\.path\]\])\/route\.js):\d{1,9}:\d{1,9}$/,
  /^\/app\/packages\/kp-template\/(?:index\.cjs|limits\.cjs|assets\/lib\/(?:contract-docx|kp-browser)\.js|assets\/public\/js\/(?:sheet-render|contract-model)\.js):\d{1,9}:\d{1,9}$/,
  /^node:(?:internal\/[A-Za-z0-9_/-]+|[a-z_]+):\d{1,9}:\d{1,9}$/,
];
const allowed = (value: unknown, whitelist: ReadonlySet<string>) => typeof value === "string" && whitelist.has(value) ? value : undefined;
function frames(stack: unknown): string[] {
  if (typeof stack !== "string") return [];
  // Первая строка и имена функций могут содержать данные; сохраняются только статические пути к коду.
  return stack.slice(0, 16_384).split("\n").slice(1, 40).flatMap(line => {
    const location = /^\s+at (?:.* \()?((?:\/app\/|node:)[^()\s]+:\d+:\d+)\)?$/.exec(line)?.[1];
    return location && staticFrames.some(pattern => pattern.test(location)) ? [location] : [];
  }).slice(0, 5);
}

function errorFacts(error: unknown) {
  const fields = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const meta = fields.meta && typeof fields.meta === "object" ? fields.meta as Record<string, unknown> : {};
  const code = allowed(fields.code, codes) ?? allowed(fields.errorCode, codes);
  const sqlState = [fields.code, fields.sqlState, fields.sqlstate, meta.code, meta.sqlState, meta.sqlstate]
    .map(value => allowed(value, sqlStates)).find(value => value !== undefined);
  return { fields, code, sqlState };
}

export function reportKpApiError(error: unknown, action: ApiAction | undefined, surface: "session" | "bearer"): void {
  try {
    const { fields, code, sqlState } = errorFacts(error);
    console.error("KP_API_UNEXPECTED", { action, surface, errorClass: allowed(fields.name, classes) ?? "UnknownError",
      ...(code ? { code } : {}), ...(sqlState ? { sqlState } : {}), frames: frames(fields.stack) });
  } catch {
    // Ошибка диагностики не должна менять HTTP-ответ или запускать повтор бизнес-операции.
  }
}

export type ContractRenderPhase = RendererPhase | "STAGE" | "CLAIM_BEFORE" | "CLAIM_AFTER" | "DOCX_INPUT";
const contractRenderCodes = new Set([
  "KP_RENDER_STALLED", "KP_RENDERER_CONFIGURATION_INVALID", "KP_RENDERER_SECRET_REQUIRED",
  "KP_RENDERER_REQUEST_LIMIT", "KP_RENDERER_RESPONSE_EMPTY", "KP_RENDERER_RESPONSE_LIMIT", "KP_RENDERER_RESPONSE_INVALID",
  "KP_RENDERER_PDF_INVALID", "KP_CONTRACT_RENDER_LIMIT", "KP_JOB_LEASE_LOST", "KP_JOB_ACTOR_MISMATCH",
  "KP_JOB_SOURCE_MISMATCH", "KP_ARTIFACT_IO_FAILED", "KP_ARTIFACT_CHECKSUM", "KP_ARTIFACT_UNAVAILABLE",
  "CONTRACT_STALLED_PREPARE", "CONTRACT_STALLED_APPENDIX", "CONTRACT_STALLED_DOCX", "CONTRACT_STALLED_STORAGE",
]);

export function reportContractRenderError(claim: ContractClaim, stage: ContractRenderStage, phase: ContractRenderPhase, error: unknown): void {
  try {
    const { fields, code, sqlState } = errorFacts(error);
    const businessCode = allowed(fields.code, contractRenderCodes) ?? allowed(fields.message, contractRenderCodes);
    const status = error instanceof RendererHttpError ? error.httpStatus : undefined;
    console.error(JSON.stringify({
      event: "KP_CONTRACT_RENDER_ATTEMPT_FAILED", jobId: claim.id, attempt: claim.attempt, stage, phase,
      code: code ?? businessCode ?? (status ? "KP_RENDERER_HTTP_FAILED" : "KP_RENDER_ATTEMPT_FAILED"),
      ...(status ? { status } : {}), ...(sqlState ? { sqlState } : {}),
    }));
  } catch {
    // Диагностика не меняет исход попытки и порядок освобождения аренды.
  }
}
