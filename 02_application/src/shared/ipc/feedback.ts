import type { AppLanguage } from "../../domain/entities/app-settings.js";

export type FeedbackSection = "match" | "opponents" | "maps" | "analysis" | "notes" | "settings" | "info";
export type FeedbackCategory = "bug" | "idea" | "other";
export type FeedbackReplay = { readonly ticket: string; readonly name: string; readonly size: number };
export type FeedbackRequest = {
  readonly requestId: string;
  readonly category: FeedbackCategory;
  readonly section: FeedbackSection;
  readonly language: AppLanguage;
  readonly message: string;
  readonly contact: string;
  /** Optional, normalized JPEG bytes as base64. No path, filename or data URI. */
  readonly screenshot?: string;
  /** References the native dialog's in-memory copy, never a path. */
  readonly replay?: { readonly ticket: string; readonly consent: true };
};

export type FeedbackBridge = {
  status(): Promise<"enabled" | "unconfigured" | "offline">;
  chooseReplay(expectedId?: string): Promise<FeedbackReplay | null>;
  discardReplay(ticket: string): Promise<void>;
  send(request: FeedbackRequest): Promise<{ id: string }>;
};

export const feedbackMessageLimit = 1200;
export const feedbackContactLimit = 100;
export const supportInvite = "https://discord.gg/xrY5E3VmCY";

// Catch common accidental pastes. This is a guardrail, not a way to redact arbitrary text.
export function containsFeedbackSecret(text: string): boolean {
  return /(?:\bsk-[a-z\d_-]{12,}|\bAIza[\w-]{20,}|\bgh[pousr]_[\w-]{20,}|\bgithub_pat_[\w-]{20,}|\bBearer\s+\S{12,}|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)/i.test(text);
}

export function feedbackReceipt(id: string): string {
  return "FB-" + id.replaceAll("-", "").slice(0, 12).toUpperCase();
}
