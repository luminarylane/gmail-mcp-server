/**
 * Fetch-based Gmail API client — drafts only.
 *
 * No SDK — uses raw fetch against the Gmail REST API. This server has no
 * send capability; it only ever creates drafts for the account owner to
 * review and send themselves.
 */

import { createHash } from "node:crypto";

const API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST_TIMEOUT = 30_000; // 30s for standard requests

// --- Client cache ---

export const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const MAX_CACHE_SIZE = 50;

interface CachedClient {
  client: GmailClient;
  createdAt: number;
}

const clientCache = new Map<string, CachedClient>();

export function credentialHash(accessToken: string): string {
  return createHash("sha256").update(accessToken).digest("hex").slice(0, 16);
}

// --- Draft composition helpers ---

/** base64url-encode a string (standard base64 with URL-safe substitutions, no padding). */
function base64UrlEncode(raw: string): string {
  return Buffer.from(raw, "utf-8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Build an RFC 2822 MIME message. Omits the To header entirely when `to` is empty. */
function buildMimeMessage({
  to,
  subject,
  body,
}: {
  to?: string;
  subject: string;
  body: string;
}): string {
  const lines: string[] = [];
  if (to && to.trim()) {
    lines.push(`To: ${to}`);
  }
  lines.push(`Subject: ${subject}`);
  lines.push("");
  lines.push(body);
  return lines.join("\r\n");
}

export interface CreateDraftResult {
  draftId: string;
  messageId: string;
  draftUrl: string;
}

// --- Gmail API client ---

export class GmailClient {
  constructor(private readonly accessToken: string) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
    };
  }

  /** Create a Gmail draft. Never sends — draft-only, by design. */
  async createDraft({
    to,
    subject,
    body,
  }: {
    to?: string;
    subject: string;
    body: string;
  }): Promise<CreateDraftResult> {
    const raw = base64UrlEncode(buildMimeMessage({ to, subject, body }));

    const response = await fetch(`${API_BASE}/drafts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ message: { raw } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });

    if (!response.ok) {
      await this.throwApiError(response, "POST /drafts");
    }

    const result = (await response.json()) as {
      id?: string;
      message?: { id?: string; threadId?: string };
    };
    if (!result.id || !result.message?.id) {
      throw new Error(
        `Gmail draft created but response missing id/message.id. Response keys: ${Object.keys(result).join(", ")}`,
      );
    }

    return {
      draftId: result.id,
      messageId: result.message.id,
      draftUrl: `https://mail.google.com/mail/u/0/#drafts?compose=${result.message.id}`,
    };
  }

  private async throwApiError(
    response: Response,
    context: string,
  ): Promise<never> {
    let detail: string;
    try {
      detail = await response.text();
    } catch {
      detail = "(could not read error body)";
    }
    const err = new Error(
      `Gmail API error ${response.status} (${context}): ${detail}`,
    );
    (err as Error & { status: number }).status = response.status;
    (err as Error & { detail: string }).detail = detail;
    throw err;
  }
}

// --- Factory ---

function evictStale(cache: Map<string, { createdAt: number }>): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.createdAt >= CACHE_TTL_MS) {
      cache.delete(key);
    }
  }
}

export function createClient(accessToken: string): GmailClient {
  const key = credentialHash(accessToken);

  // Check cache
  const cached = clientCache.get(key);
  if (cached && Date.now() - cached.createdAt < CACHE_TTL_MS) {
    return cached.client;
  }

  // Evict stale entries before adding
  evictStale(clientCache);
  if (clientCache.size >= MAX_CACHE_SIZE) {
    const oldest = clientCache.keys().next().value!;
    clientCache.delete(oldest);
  }

  const client = new GmailClient(accessToken);
  clientCache.set(key, { client, createdAt: Date.now() });
  return client;
}
