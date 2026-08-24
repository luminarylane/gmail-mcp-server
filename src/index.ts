#!/usr/bin/env node
/**
 * Standalone Gmail MCP Server
 *
 * Pure Gmail API wrapper over stdio. No database, no auth layer.
 * Credentials passed directly per tool call or via env vars.
 *
 * Auth: OAuth 2.0 bearer token (single accessToken).
 * Set GMAIL_ACCESS_TOKEN env var or pass accessToken per call.
 * Scope: gmail.compose ONLY — this server has no send capability.
 *
 * Draft-only, by design: the single tool creates a Gmail draft for the
 * account owner to review and send themselves. Lane never sends.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createClient, GmailClient } from "./client.js";
import logger from "./lib/logger.js";
import {
  getSessionTrace,
  flushLangfuse,
  shutdownLangfuse,
} from "./lib/langfuse.js";
import { textResult, errorResult, senseResult } from "./response.js";
import { waitForRateLimit, withRetry } from "./rate-limiter.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

// Env-based defaults
const DEFAULT_ACCESS_TOKEN = process.env.GMAIL_ACCESS_TOKEN;

// --- Credential resolution ---

interface CredentialArgs {
  accessToken?: string;
}

function resolveAccessToken(args: CredentialArgs): string | null {
  return args.accessToken || DEFAULT_ACCESS_TOKEN || null;
}

// --- Discriminated union for client result ---

type ClientResult =
  | { ok: true; client: GmailClient }
  | { ok: false; error: ReturnType<typeof errorResult> };

async function getClient(
  args: CredentialArgs,
  toolName?: string,
): Promise<ClientResult> {
  const token = resolveAccessToken(args);
  if (!token) {
    return {
      ok: false,
      error: errorResult(
        "Missing credentials",
        "Provide accessToken as argument, or set GMAIL_ACCESS_TOKEN env var.",
      ),
    };
  }

  // Check rate limit
  const limit = await waitForRateLimit(toolName);
  if (!limit.allowed) {
    const retryAfterSeconds = Math.ceil(limit.retryAfterMs / 1000);
    return {
      ok: false,
      error: errorResult(
        "Rate limited",
        `Gmail API rate limit reached. Wait ${retryAfterSeconds}s then retry this exact tool call with the same arguments.`,
        {
          retryAfterSeconds,
          action:
            retryAfterSeconds <= 120
              ? `RETRY_AFTER_WAIT: Sleep ${retryAfterSeconds}s then retry this tool call.`
              : `DEFER: Rate limit cooldown is ${retryAfterSeconds}s. Queue this operation for later or switch to a different task.`,
        },
      ),
    };
  }

  try {
    const client = createClient(token);
    return { ok: true, client };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    return {
      ok: false,
      error: errorResult(
        "Client error",
        `Failed to create Gmail client: ${msg}`,
      ),
    };
  }
}

// --- Safe handler wrapper ---

function extractApiDetail(e: unknown): string | undefined {
  if (typeof e === "object" && e !== null && "detail" in e) {
    return String((e as { detail: string }).detail);
  }
  return undefined;
}

/** Suggest a workaround the agent can act on for common Gmail API errors. */
function suggestAction(
  statusCode: number | undefined,
  detail: string | undefined,
): string | undefined {
  if (statusCode === 401) {
    return "AUTH_EXPIRED: Access token expired, reconnect Gmail.";
  }

  if (statusCode === 403) {
    const d = (detail || "").toLowerCase();
    if (d.includes("ratelimitexceeded") || d.includes("dailylimitexceeded")) {
      return "RATE_LIMITED: Gmail rate limit hit. The rate limiter will handle backoff — retry this exact tool call.";
    }
    return "SCOPE_MISSING: Reconnect Gmail and grant gmail.compose scope.";
  }

  if (statusCode === undefined) {
    return "NETWORK_ERROR: Request did not reach Gmail. Check connectivity and retry.";
  }

  return undefined;
}

function safeHandler<T>(
  toolName: string,
  handler: (
    args: T,
  ) => Promise<ReturnType<typeof textResult | typeof senseResult>>,
): (
  args: T,
) => Promise<
  ReturnType<typeof textResult | typeof senseResult | typeof errorResult>
> {
  return async (args: T) => {
    const trace = getSessionTrace("gmail-mcp-server");
    const { accessToken: _accessToken, ...loggedArgs } =
      (args as Record<string, unknown>) ?? {};
    const span = trace?.span({ name: `tool:${toolName}`, input: loggedArgs });
    const start = Date.now();
    logger.error(`[${toolName}] ← called`);
    try {
      const result = await handler(args);
      logger.error(`[${toolName}] → ok (${Date.now() - start}ms)`);
      span?.update({ output: result });
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const detail = extractApiDetail(e);
      const statusCode =
        typeof e === "object" && e !== null && "status" in e
          ? (e as { status: number }).status
          : undefined;
      const action = suggestAction(statusCode, detail);
      logger.error(
        `[${toolName}] → error (${Date.now() - start}ms): ${msg}${detail ? ` — ${detail}` : ""}`,
      );
      span?.update({
        output: { error: detail || msg, statusCode },
        level: "ERROR",
      });
      return errorResult("API error", `${toolName} failed: ${detail || msg}`, {
        ...(statusCode && { statusCode }),
        ...(detail && detail !== msg && { rawError: msg }),
        ...(action && { action }),
      });
    } finally {
      span?.end();
    }
  };
}

// --- Server Setup ---

const server = new McpServer({
  name: "gmail-mcp-server",
  version,
});

const credentialFields = {
  accessToken: z
    .string()
    .optional()
    .describe(
      "Gmail OAuth 2.0 access token. Falls back to GMAIL_ACCESS_TOKEN env var.",
    ),
};

server.registerTool(
  "gmail_draft_compose",
  {
    description:
      "Create a Gmail draft. Draft-only — this server has no send capability. " +
      "The owner reviews the draft in Gmail and sends it themselves.",
    inputSchema: {
      ...credentialFields,
      to: z
        .string()
        .optional()
        .describe(
          "Recipient email address. Leave empty if unknown — the owner fills it in when reviewing the draft.",
        ),
      subject: z.string().describe("Email subject line"),
      body: z.string().describe("Email body, plain text"),
    },
  },
  safeHandler("gmail_draft_compose", async (args) => {
    if (!args.subject.trim())
      return errorResult("Invalid input", "subject cannot be empty");
    if (!args.body.trim())
      return errorResult("Invalid input", "body cannot be empty");

    const result = await getClient(args, "gmail_draft_compose");
    if (!result.ok) return result.error;
    const { client } = result;

    const draft = await withRetry(() =>
      client.createDraft({ to: args.to, subject: args.subject, body: args.body }),
    );

    return textResult(draft);
  }),
);

// --- Start ---

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.error("Gmail MCP Server running on stdio");
}

main().catch(async (e) => {
  logger.error({ err: e }, "Fatal");
  await flushLangfuse();
  await shutdownLangfuse();
  process.exit(1);
});
