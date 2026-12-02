"use client";
import { ChatWorkContext } from "@/components/owner/chat-work-context";
import { chatWorkHeaders, chatWorkOptions, changeChatWork, showChatWorkContext, type ChatWorkSelection } from "@/lib/chat-work-selection";
import { WorkThread } from "@/components/owner/work-thread";
import { BetaChatUsage } from "@/components/owner/beta-chat-usage";

import { toolPresentation } from "@/lib/tool-presentation";
import { ownerLocalStorage, ownerSessionStorage } from "@/lib/owner-browser-storage";


import { Client, conversationOf, type ClientSessionState, type MessageContent as EveMessageContent, type SessionStreamEvent } from "eve/client";
import { archiveMessages, isCurrentTurnBoundaryEvent, isEve27Event, separateChatHistory, type SavedChatEvent } from "../lib/eve-chat-history";
import { activeTurn } from "eve/events";
import { useEveAgent } from "eve/react";
import type { EveMessage, EveMessagePart } from "eve/react";
import { Button, Dialog, Input, InputArea, LinkButton, Loader } from "@cloudflare/kumo";
import {
  AlarmIcon,
  ArrowClockwiseIcon,
  ArrowUpIcon,
  BrainIcon,
  CalendarCheckIcon,
  ChatsCircleIcon,
  CaretDownIcon,
  CheckIcon,
  CopyIcon,
  FileIcon,
  FilesIcon,
  GearSixIcon,
  GitBranchIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  KeyIcon,
  MicrophoneIcon,
  MonitorIcon,
  PaperclipIcon,
  PencilSimpleIcon,
  PlusIcon,
  PushPinIcon,
  PushPinSlashIcon,
  SidebarSimpleIcon,
  SparkleIcon,
  StarIcon,
  StopIcon,
  TargetIcon,
  TrashIcon,
  WrenchIcon,
  TrayIcon,
  UsersThreeIcon,
  XIcon,
} from "@phosphor-icons/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { performCancelTurn } from "@/lib/chat-stop";
import { deleteThreadOnServer } from "@/lib/thread-delete";
import { useReattachNotice } from "@/lib/chat-reattach-notice";
import { persistChatUpload, inspectChatUploads } from "@/lib/chat-file-client";
import type { ChatFileView } from "@/lib/files-api";

import { CommandPalette } from "@/components/command-palette";
import { ChannelsWorkspace } from "@/components/channels-workspace";
import dynamic from "next/dynamic";
const ComputerWorkspace = dynamic(() => import("@/components/computer-workspace").then(module => module.ComputerWorkspace), {
  ssr: false,
  loading: () => <p role="status">Opening Computer…</p>,
});
import { EmailClient } from "@/components/email-client";
import { FilesPage } from "@/components/files-page";
import {
  CapabilityNotice,
  type CapabilityNoticeState,
} from "@/components/capability-notice";
import { ManagePanel } from "@/components/manage-panel";
import { AgentsPanel } from "@/components/agents-panel";
import { GoalsPanel } from "@/components/goals-panel";
import { KnowledgePanel } from "@/components/knowledge-panel";
import { ReviewPanel } from "@/components/review-panel";

import { useDestinationAllowed, useExternalLinksAllowed } from "@/components/owner/destination-gate";
import { AlphaQualificationNotice } from "@/components/owner/alpha-qualification-label";
import { ResultsPanel } from "@/components/results-panel";
import { Markdown } from "@/components/markdown";
import { TaskRunCard } from "@/components/task-run-card";
import { usePushNotifications } from "@/components/use-push";
import {
  Attachment,
  AttachmentAction,
  AttachmentActions,
  AttachmentContent,
  AttachmentDescription,
  AttachmentGroup,
  AttachmentMedia,
  AttachmentTitle,
  AttachmentTrigger,
} from "@/components/ui/attachment";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Marker, MarkerContent, MarkerIcon } from "@/components/ui/marker";
import { Message, MessageContent } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";
import { EnterpriseMissionCard } from "@/components/enterprise-mission-card";
import { AGENT_NAME, OWNER_NAME } from "@/lib/identity";
import { setupRequiredCapabilityLabels } from "@/lib/capability-notice";
import type { CapabilityStatus } from "@/lib/capabilities";
import type { SolutionPack } from "@/lib/solution-packs";
import type { RoleDefinition } from "@/lib/role-catalog";
import { cn } from "@/lib/utils";
import { reconcileChatSession } from "@/lib/chat-session";
import { latestTurnFailed, latestTurnContextLimit } from "@/app/chat-turn-failure";
import {
  saveThreadForCurrentOwner,
  subscribeToThreadOwnerConflicts,
  threadApiPath,
  threadHasOwnerConflict,
} from "@/lib/thread-owner-conflict";

const THREADS_KEY = "eve-web-threads";
const SEEN_KEY = "eve-web-threads-seen";
const LEGACY_CHAT_KEY = "eve-web-chat";
const MODEL_KEY = "eve-web-model";
const DEFAULT_MODEL_ID = "anthropic/claude-sonnet-5";
const REASONING_KEY = "eve-web-reasoning";

/**
 * Reasoning effort riding along with each turn. "default" sends nothing and
 * leaves the provider's own default; the rest map to the AI SDK's
 * provider-agnostic effort levels (availability varies by model).
 */
const REASONING_OPTIONS = [
  { id: "default", name: "Default", description: "The model's own default" },
  { id: "none", name: "None", description: "No thinking; fastest replies" },
  { id: "minimal", name: "Minimal", description: "Barely any thinking" },
  { id: "low", name: "Low", description: "Quick thinking" },
  { id: "medium", name: "Medium", description: "Balanced thinking" },
  { id: "high", name: "High", description: "Thorough thinking; slower" },
  { id: "xhigh", name: "X-High", description: "Maximum thinking where supported" },
] as const;

type ReasoningId = (typeof REASONING_OPTIONS)[number]["id"];

function loadSavedReasoning(): ReasoningId {
  try {
    const saved = ownerLocalStorage.getItem(REASONING_KEY);
    return REASONING_OPTIONS.some((option) => option.id === saved) ? (saved as ReasoningId) : "default";
  } catch {
    return "default";
  }
}

interface ModelOption {
  id: string;
  name: string;
  description?: string | null;
  pricing?: { input: string; output: string } | null;
}

const MODEL_FAVORITES_KEY = "eve-web-model-favorites";

function loadModelFavorites(): string[] {
  try {
    const raw = ownerLocalStorage.getItem(MODEL_FAVORITES_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function modelProvider(id: string): string {
  return id.split("/")[0] ?? id;
}

/** Rough cost tier from the per-token input price: $ under $1/M, $$ under $5/M, $$$ above. */
function priceTier(pricing: ModelOption["pricing"]): string {
  const perToken = Number(pricing?.input);
  if (!Number.isFinite(perToken) || perToken <= 0) return "";
  const perMillion = perToken * 1_000_000;
  return perMillion < 1 ? "$" : perMillion < 5 ? "$$" : "$$$";
}

function loadSavedModel(): string {
  try {
    return ownerLocalStorage.getItem(MODEL_KEY) ?? DEFAULT_MODEL_ID;
  } catch {
    return DEFAULT_MODEL_ID;
  }
}

function chatKey(threadId: string): string {
  return `eve-web-chat:${threadId}`;
}

type ComposerFocus = { threadId: string; start: number; end: number; direction: "forward" | "backward" | "none" };

interface SavedChat {
  workSelection?: ChatWorkSelection;
  workContextLocked?: boolean;
  events?: readonly SavedChatEvent[];
  session?: ClientSessionState;
  /** When this device wrote the copy; lets cross-device sync spot staleness. */
  savedAt?: number;
  /**
   * Set on threads forked from a message. eve sessions are append-only, so a
   * fork starts a fresh session; this transcript rides along as one-turn
   * client context on the fork's first send so the agent knows the history.
   */
  forkContext?: string;
  /**
   * Set when a mid-turn reload reattach could not reach the session stream.
   * The last saved reply may be incomplete; cleared on next user send.
   */
  reattachIncomplete?: boolean;
}

interface ThreadMeta {
  id: string;
  title: string;
  updatedAt: number;
  pinned?: boolean;
  /** Set once the user renames a thread, so auto-titles stop overwriting it. */
  renamed?: boolean;
  /** Who started the thread; reminder/webhook threads get a sidebar badge. */
  origin?: "web" | "reminder" | "webhook" | "email" | "notification" | "voice";
  /** Persistent Agent used for this conversation; absent means the primary Agent. */
  agentId?: string;
  agentName?: string;
  /** On-demand Role applied to this conversation; never creates a persistent Agent. */
  roleId?: string;
  roleName?: string;
}

interface ThreadIndex {
  activeId: string;
  threads: ThreadMeta[];
}

function newThreadMeta(): ThreadMeta {
  return { id: browserRandomId(), title: "New chat", updatedAt: Date.now() };
}

function browserRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues(bytes);
  if (bytes.every((byte) => byte === 0)) {
    return `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function loadThreadIndex(): ThreadIndex {
  try {
    const raw = ownerLocalStorage.getItem(THREADS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ThreadIndex;
      if (Array.isArray(parsed.threads) && parsed.threads.length > 0) {
        const activeId = parsed.threads.some((thread) => thread.id === parsed.activeId)
          ? parsed.activeId
          : parsed.threads[0].id;
        return { activeId, threads: parsed.threads };
      }
    }
    // First run with threads: migrate the old single-chat storage into one.
    const meta = newThreadMeta();
    const legacy = ownerLocalStorage.getItem(LEGACY_CHAT_KEY);
    if (legacy) {
      ownerLocalStorage.setItem(chatKey(meta.id), legacy);
      ownerLocalStorage.removeItem(LEGACY_CHAT_KEY);
    } else {
      saveLocalChat(meta.id, {});
    }
    return { activeId: meta.id, threads: [meta] };
  } catch {
    const meta = newThreadMeta();
    saveLocalChat(meta.id, {});
    return { activeId: meta.id, threads: [meta] };
  }
}

function loadSavedChat(threadId: string): SavedChat | null {
  try {
    const raw = ownerLocalStorage.getItem(chatKey(threadId));
    return raw ? (JSON.parse(raw) as SavedChat) : null;
  } catch {
    return null;
  }
}

/**
 * True when a saved chat was interrupted mid-turn: it has a server session
 * but its event log never reached the turn's settled boundary. The server
 * keeps running such turns (eve sessions are durable); the UI reattaches to
 * the session stream and catches up. Chats parked on a human-input prompt
 * are settled for our purposes - the normal composer path answers those.
 */
function isInterruptedChat(chat: SavedChat): boolean {
  if (chat.session?.sessionId === undefined) return false;
  if (!chat.events?.length) return true;
  const { current } = separateChatHistory(chat.events, chat.session.sessionId);
  if (!current.length) return false;
  const turn = activeTurn(conversationOf(current).view);
  if (!turn) return false;
  const latestTurnFact = current.findLast(event =>
    event.type === "turn.started" || event.type === "turn.paused" || event.type === "turn.settled");
  return latestTurnFact?.type !== "turn.paused";
}

function saveLocalChat(threadId: string, chat: SavedChat): void {
  try {
    ownerLocalStorage.setItem(chatKey(threadId), JSON.stringify({ ...chat, savedAt: Date.now() }));
  } catch {
    // Storage full or unavailable; the server copy still gets written.
  }
}

// --- Server persistence (Neon via /api/threads, same basic-auth realm) ---

function threadMetaBody(meta: ThreadMeta) {
  return {
    title: meta.title,
    updatedAt: meta.updatedAt,
    pinned: meta.pinned === true,
    renamed: meta.renamed === true,
    origin: meta.origin,
    agentId: meta.agentId,
    agentName: meta.agentName,
    roleId: meta.roleId,
    roleName: meta.roleName,
  };
}

function putThreadToServer(meta: ThreadMeta, chat: SavedChat): void {
  void saveThreadForCurrentOwner(meta.id, { ...threadMetaBody(meta), chat });
}

/** Persists rename/pin changes without re-uploading the chat payload. */
function putThreadMetaToServer(meta: ThreadMeta): void {
  void saveThreadForCurrentOwner(meta.id, threadMetaBody(meta));
}

// deleteThreadOnServer is imported from @/lib/thread-delete

async function fetchServerThreads(): Promise<ThreadMeta[] | null> {
  try {
    const response = await fetch("/api/threads");
    if (!response.ok) return null;
    const body = (await response.json()) as { threads?: ThreadMeta[] };
    return Array.isArray(body.threads) ? body.threads : null;
  } catch {
    return null;
  }
}

async function fetchServerChat(id: string): Promise<SavedChat | null> {
  const url = threadApiPath(id);
  if (!url) return null;
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const body = (await response.json()) as { chat?: SavedChat };
    return body.chat ?? null;
  } catch {
    return null;
  }
}

function toThreadTitle(text: string): string {
  const oneLine = text.replaceAll("\n", " ").trim();
  return oneLine.length > 44 ? `${oneLine.slice(0, 44).trimEnd()}…` : oneLine;
}

function deriveTitle(messages: readonly EveMessage[]): string | null {
  for (const message of messages) {
    if (message.role !== "user") continue;
    for (const part of message.parts) {
      if (part.type === "text" && part.text.trim().length > 0) {
        return toThreadTitle(part.text);
      }
    }
  }
  return null;
}

interface TurnUsage {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}k`;
  return String(count);
}

function formatUsage(usage: TurnUsage): string {
  const pieces: string[] = [];
  if (usage.costUsd > 0) {
    pieces.push(`$${usage.costUsd.toFixed(usage.costUsd < 0.01 ? 4 : 2)}`);
  }
  pieces.push(`${formatTokens(usage.inputTokens)} in / ${formatTokens(usage.outputTokens)} out`);
  // Prompt-cache health: the share of input tokens served from the provider's
  // prompt cache. Shown only when the provider reported cache activity at all,
  // so models without cache reporting don't render a misleading 0%. A thread
  // stuck at 0% means every turn re-ingests the whole prompt (slow and ~10x
  // input price) - that's a regression worth investigating.
  if (usage.inputTokens > 0 && usage.cacheReadTokens + usage.cacheWriteTokens > 0) {
    pieces.push(`${Math.round((100 * usage.cacheReadTokens) / usage.inputTokens)}% cached`);
  }
  return pieces.join(" · ");
}

function messageText(message: EveMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
}

// --- Composer attachments ---

interface PendingAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  dataUrl: string;
  file: File;
  uploaded?: ChatFileView;
}

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function formatBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

// --- Slash commands ---

interface SlashCommand {
  name: string;
  description: string;
  /** Text placed in the composer when the command is picked. */
  prompt: string;
}

const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    name: "schedule",
    description: "What's on the calendar today",
    prompt: "Check my schedule for today.",
  },
  {
    name: "week",
    description: "The week ahead",
    prompt: "Check my schedule for the rest of the week.",
  },
  {
    name: "hn",
    description: "Top stories on Hacker News",
    prompt: "What are the top stories on Hacker News right now?",
  },
  {
    name: "remember",
    description: "Save something to memory",
    prompt: "Remember this: ",
  },
];

function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return commands;
  return commands.filter(
    (command) =>
      command.name.toLowerCase().includes(needle) ||
      command.description.toLowerCase().includes(needle),
  );
}

// --- Voice input (Web Speech API; typed minimally since TS lacks lib types) ---

interface SpeechResultEvent {
  resultIndex: number;
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

function getSpeechRecognition(): (new () => SpeechRecognitionLike) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function CopyButton({ text, label = "Copy message" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="xs"
      shape="square"
      aria-label={label}
      icon={copied ? CheckIcon : CopyIcon}
      className="text-kumo-subtle"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    />
  );
}

function ToolPayload({ label, value }: { label: string; value: unknown }) {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (!text || text === "{}" || text === "undefined") return null;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[10px] font-medium tracking-wide text-kumo-subtle uppercase">
        {label}
      </span>
      <pre className="max-h-64 overflow-auto rounded-md bg-kumo-recessed p-2 font-mono text-xs break-words whitespace-pre-wrap text-kumo-subtle">
        {text}
      </pre>
    </div>
  );
}

function hasVisibleParts(message: EveMessage): boolean {
  return message.parts.some((part) => {
    switch (part.type) {
      case "text":
      case "reasoning":
        return part.text.trim().length > 0;
      default:
        return true;
    }
  });
}

function formatThreadDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function dateGroup(timestamp: number): "Today" | "Yesterday" | "Older" {
  const date = new Date(timestamp);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return "Older";
}

interface ThreadSection {
  label: string | null;
  threads: ThreadMeta[];
}

function sectionThreads(
  threads: ThreadMeta[],
  query: string,
  contentMatchIds: ReadonlySet<string>,
): ThreadSection[] {
  const sorted = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
  const needle = query.trim().toLowerCase();
  if (needle.length > 0) {
    return [
      {
        label: null,
        threads: sorted.filter(
          (t) => t.title.toLowerCase().includes(needle) || contentMatchIds.has(t.id),
        ),
      },
    ];
  }
  const groups = new Map<string, ThreadMeta[]>([
    ["Pinned", []],
    ["Today", []],
    ["Yesterday", []],
    ["Older", []],
  ]);
  for (const thread of sorted) {
    groups.get(thread.pinned ? "Pinned" : dateGroup(thread.updatedAt))!.push(thread);
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 0)
    .map(([label, list]) => ({ label, threads: list }));
}

// Per-thread "last seen" timestamps behind the sidebar's unread dots. A
// thread is unread when its updatedAt has moved past the recorded seen time
// (a fired reminder created it, or another device wrote to it).
function loadSeenMap(): Record<string, number> {
  try {
    const raw = ownerLocalStorage.getItem(SEEN_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, number>)
      : {};
  } catch {
    return {};
  }
}

export function Chat({ initialView = "chat", initialPrompt }: { initialView?: MainView; initialPrompt?: string } = {}) {
  // localStorage is read in useState initializers, so only mount the chat
  // on the client to avoid an SSR/hydration mismatch.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted) {
    return <main className="h-dvh bg-kumo-canvas" />;
  }
  return <ChatApp initialView={initialView} initialPrompt={initialPrompt} />;
}

/** What the main column shows; the sidebar is shared between both. */
type MainView =
  | "chat"
  | "manage"
  | "goals"
  | "review"
  | "results"
  | "agents"
  | "computer"
  | "knowledge"
  | "channels"
  | "email"
  | "files";

function ChatApp({ initialView, initialPrompt }: { initialView: MainView; initialPrompt?: string }) {
  const [handoffWorkId] = useState(() => new URL(window.location.href).searchParams.get("work"));
  const [handoffPending, setHandoffPending] = useState(Boolean(handoffWorkId));
  const [index, setIndex] = useState<ThreadIndex>(loadThreadIndex);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const overlay = window.matchMedia("(max-width: 767px), (max-height: 499px)").matches;
    if (!sidebarOpen || !overlay) return;
    const previous = document.activeElement as HTMLElement | null;
    const drawer = sidebarRef.current;
    const controls = () => Array.from(drawer?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), a[href], summary, [tabindex="0"]',
    ) ?? []).filter((element) => element.getClientRects().length > 0 && window.getComputedStyle(element).visibility === "visible");
    // Wait for the drawer's visibility styles before moving focus into it.
    const focusFrame = window.requestAnimationFrame(() => controls()[0]?.focus());
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setSidebarOpen(false);
      } else if (event.key === "Tab") {
        const items = controls();
        const first = items[0], last = items.at(-1);
        if (!drawer?.contains(document.activeElement)) {
          event.preventDefault(); first?.focus();
        } else if (event.shiftKey && document.activeElement === first) {
          event.preventDefault(); last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault(); first?.focus();
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", onKeyDown);
      if (previous?.isConnected) previous.focus();
    };
  }, [sidebarOpen]);
  // The thread meta is kept separately from the open flag so the dialog's
  // text doesn't blank out during its closing animation.
  const [threadToDelete, setThreadToDelete] = useState<ThreadMeta | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const chatMountedRef = useRef(false);
  useEffect(() => { chatMountedRef.current = true; return () => { chatMountedRef.current = false; }; }, []);
  // The active thread's chat payload; null while it loads from the server.
  // revision bumps when a fresher server copy replaces the mounted one, so
  // ChatThread (keyed on it) remounts with the new events.
  const [activeChat, setActiveChat] = useState<{
    threadId: string;
    chat: SavedChat;
    revision?: number;
  } | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  // Thread ids whose message content matches the sidebar search (server-side
  // full-text pass); merged with the local title filter.
  const [contentMatchIds, setContentMatchIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  // Navigation command palette (Cmd+K).
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // Composer prefill for a freshly forked thread (fork via "edit & resend").
  const [pendingDraft, setPendingDraft] = useState<{ threadId: string; text: string } | null>(
    null,
  );
  // A server refresh remounts ChatThread. Retain focus only for its active composer.
  const focusedComposerThread = useRef<ComposerFocus | null>(null);
  useLayoutEffect(() => () => { focusedComposerThread.current = null; }, [index.activeId]);
  useEffect(() => {
    const clearOtherFocus = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !event.target.hasAttribute("data-thread-composer")) {
        focusedComposerThread.current = null;
      }
    };
    document.addEventListener("focusin", clearOtherFocus);
    return () => document.removeEventListener("focusin", clearOtherFocus);
  }, []);
  // Threads with a turn still running, so background threads get a dot.
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [conflictedThreadIds, setConflictedThreadIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => subscribeToThreadOwnerConflicts((id) => {
    setConflictedThreadIds((previous) => new Set(previous).add(id));
  }), []);
  // Unread dots: last-seen time per thread (see loadSeenMap).
  const [seenAt, setSeenAt] = useState<Record<string, number>>(loadSeenMap);
  // First run on this device (no stored seen map): the first server sync
  // adopts every thread as read so history doesn't arrive covered in dots.
  const needsSeenSeedRef = useRef(Object.keys(seenAt).length === 0);
  // Whether the main column shows chat, goals, or manage. The sidebar
  // stays mounted either way; the URL is kept in sync via pushState so
  // /manage is linkable and back/forward work without remounting the app.
  const [view, setView] = useState<MainView>(initialView);
  // Web push opt-in for proactive notifications.
  const push = usePushNotifications();
  // Slash-command palette: built-ins plus installed and chat-created skills.
  const [commands, setCommands] = useState<SlashCommand[]>(BUILTIN_COMMANDS);
  // Model picker: catalog from the Vercel AI Gateway, selection persisted.
  const [models, setModels] = useState<ModelOption[]>([]);
  const [model, setModel] = useState<string>(loadSavedModel);
  const [capabilityNotice, setCapabilityNotice] = useState<CapabilityNoticeState>({
    kind: "loading",
  });
  const destinationAllowed = useDestinationAllowed();
  const externalLinksAllowed = useExternalLinksAllowed();
  const [goalsIncluded, setGoalsIncluded] = useState(true);
  const [knowledgeIncluded, setKnowledgeIncluded] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/capabilities", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Capability status could not be loaded.");
        return response.json() as Promise<{ capabilities?: CapabilityStatus[] }>;
      })
      .then((body) => {
        if (body.capabilities === undefined) throw new Error("Capability status is incomplete.");
        const labels = setupRequiredCapabilityLabels(body.capabilities);
        const included = body.capabilities.find((capability) => capability.id === "goals")?.state !== "excluded";
        setGoalsIncluded(included);
        const hasKnowledge = body.capabilities.find((capability) => capability.id === "knowledge")?.state !== "excluded";
        setKnowledgeIncluded(hasKnowledge);
        if (
          !included &&
          (window.location.pathname.startsWith("/goals") ||
            window.location.pathname.startsWith("/review"))
        ) {
          setView("chat");
          window.history.replaceState(null, "", "/chat");
        }
        if (!hasKnowledge && window.location.pathname.startsWith("/knowledge")) {
          setView("chat");
          window.history.replaceState(null, "", "/chat");
        }
        setCapabilityNotice(labels.length > 0 ? { kind: "limited", labels } : { kind: "ready" });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setCapabilityNotice({ kind: "unavailable" });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!externalLinksAllowed) return;
    void fetch("/api/models")
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { models?: ModelOption[] } | null) => {
        if (!body?.models?.length) return;
        setModels(body.models);
        // A saved model that left the catalog would fail every turn; fall
        // back to the default rather than keep sending a stale id.
        setModel((current) => {
          if (body.models?.some((option) => option.id === current)) return current;
          try {
            ownerLocalStorage.setItem(MODEL_KEY, DEFAULT_MODEL_ID);
          } catch {
            // Storage unavailable; the reset still applies for this session.
          }
          return DEFAULT_MODEL_ID;
        });
      })
      .catch(() => undefined);
  }, []);

  function selectModel(id: string) {
    setModel(id);
    try {
      ownerLocalStorage.setItem(MODEL_KEY, id);
    } catch {
      // Storage unavailable; the selection still applies for this session.
    }
  }

  // Reasoning effort picker, persisted like the model selection.
  const [reasoning, setReasoning] = useState<ReasoningId>(loadSavedReasoning);

  function selectReasoning(id: ReasoningId) {
    setReasoning(id);
    try {
      ownerLocalStorage.setItem(REASONING_KEY, id);
    } catch {
      // Storage unavailable; the selection still applies for this session.
    }
  }

  // Callbacks fired from ChatThread need the current meta, not the one
  // captured when the thread mounted.
  const indexRef = useRef(index);
  useEffect(() => {
    indexRef.current = index;
  }, [index]);

  useEffect(() => {
    try {
      ownerLocalStorage.setItem(THREADS_KEY, JSON.stringify(index));
    } catch {
      // Storage full or unavailable; sessions still live server-side.
    }
  }, [index]);

  useEffect(() => {
    try {
      ownerLocalStorage.setItem(SEEN_KEY, JSON.stringify(seenAt));
    } catch {
      // Storage full or unavailable; dots reset on reload at worst.
    }
  }, [seenAt]);

  // The open thread is always caught up: record its latest activity as seen.
  useEffect(() => {
    const active = index.threads.find((thread) => thread.id === index.activeId);
    if (!active) return;
    setSeenAt((prev) =>
      (prev[active.id] ?? 0) >= active.updatedAt ? prev : { ...prev, [active.id]: active.updatedAt },
    );
  }, [index]);

  // Warm the session route after the signed owner boundary has admitted the
  // page, so the first message does not pay the backend's cold-start cost.
  useEffect(() => {
    void fetch("/eve/v1/info").catch(() => undefined);
    // Canonical initialization creates the configured primary Agent exactly
    // once for new and upgraded deployments; subsequent calls are read-only.
    void fetch("/api/agents").catch(() => undefined);
  }, []);

  // Put every installed and saved skill one "/" away.
  useEffect(() => {
    void fetch("/api/commands")
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { commands?: { name: string; description: string }[] } | null) => {
        if (!body?.commands?.length) return;
        const skillCommands: SlashCommand[] = body.commands
          .filter((skill) => !BUILTIN_COMMANDS.some((builtin) => builtin.name === skill.name))
          .map((skill) => ({
            name: skill.name,
            description: skill.description || "Saved skill",
            prompt: `Use your "${skill.name}" skill.`,
          }));
        setCommands([...BUILTIN_COMMANDS, ...skillCommands]);
      })
      .catch(() => undefined);
  }, []);

  // Pull the server's thread list on load: prefer the newer copy of each
  // thread, adopt threads created on other devices, and upload any threads
  // the server doesn't know about yet. Re-synced on focus and on a slow
  // interval so proactive threads (fired reminders) show up while the app
  // stays open.
  useEffect(() => {
    function syncServerThreads() {
      void fetchServerThreads().then((serverThreads) => {
        if (!serverThreads) return;
        const serverIds = new Set(serverThreads.map((thread) => thread.id));
        for (const thread of indexRef.current.threads) {
          if (serverIds.has(thread.id) || threadHasOwnerConflict(thread.id)) continue;
          const chat = loadSavedChat(thread.id);
          if (chat?.events?.length) putThreadToServer(thread, chat);
        }
        setIndex((prev) => {
          const byId = new Map<string, ThreadMeta>(
            serverThreads.map((thread) => [thread.id, thread]),
          );
          for (const thread of prev.threads) {
            const existing = byId.get(thread.id);
            if (!existing) byId.set(thread.id, thread);
            else if (thread.updatedAt > existing.updatedAt)
              // Local copy wins, but origin is server-authored: keep it.
              byId.set(thread.id, { ...thread, origin: thread.origin ?? existing.origin });
          }
          const threads = [...byId.values()];
          const activeId = threads.some((thread) => thread.id === prev.activeId)
            ? prev.activeId
            : [...threads].sort((a, b) => b.updatedAt - a.updatedAt)[0].id;
          return { activeId, threads };
        });
        // First run on this device: adopt everything as read so history
        // doesn't arrive covered in dots. After that, only new activity dots.
        if (needsSeenSeedRef.current) {
          needsSeenSeedRef.current = false;
          setSeenAt((prev) => {
            const seeded: Record<string, number> = {};
            for (const thread of serverThreads) seeded[thread.id] = thread.updatedAt;
            for (const thread of indexRef.current.threads) {
              seeded[thread.id] = Math.max(seeded[thread.id] ?? 0, thread.updatedAt);
            }
            return { ...seeded, ...prev };
          });
        }
      });
    }
    syncServerThreads();
    const timer = setInterval(syncServerThreads, 60_000);
    window.addEventListener("focus", syncServerThreads);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", syncServerThreads);
    };
  }, []);

  // Resolve the active thread's chat: localStorage first, then the server
  // One stream reattach per thread visit: onResumed records the attempt so a
  // dead stream can't loop settle -> remount -> reattach. Navigating away and
  // back grants a fresh attempt.
  const resumeAttemptRef = useRef(new Map<string, number>());

  // (for threads that live on another device or after cleared storage).
  // Local hits resolve during render so switching threads never paints the
  // intermediate spinner frame.
  if (activeChat?.threadId !== index.activeId) {
    resumeAttemptRef.current.clear();
    const local = loadSavedChat(index.activeId);
    if (local) setActiveChat({ threadId: index.activeId, chat: local });
  }
  // Fetch from the server when there's no local copy, or when the thread's
  // synced updatedAt says another device wrote after our local savedAt (the
  // local copy is stale). refreshedRef stops clock skew between devices from
  // refetching the same state forever.
  const refreshedRef = useRef<string | null>(null);
  useEffect(() => {
    const threadId = index.activeId;
    if (busyIds.has(threadId)) return; // never clobber a streaming turn
    const meta = index.threads.find((thread) => thread.id === threadId);
    const local = loadSavedChat(threadId);
    const stale = local !== null && meta !== undefined && (local.savedAt ?? 0) < meta.updatedAt;
    if (local && !stale) return;
    const refreshKey = `${threadId}:${meta?.updatedAt ?? 0}`;
    if (local && refreshedRef.current === refreshKey) return;
    let cancelled = false;
    void fetchServerChat(threadId).then((chat) => {
      if (cancelled) return;
      refreshedRef.current = refreshKey;
      if (local !== null && (chat?.events?.length ?? 0) <= (local.events?.length ?? 0)) {
        // The server copy isn't ahead of ours (often our own PUT still in
        // flight). Re-stamp the local copy as fresh so we stop probing.
        saveLocalChat(threadId, local);
        return;
      }
      if (chat) saveLocalChat(threadId, chat);
      setActiveChat((prev) => {
        if (!chat && prev?.threadId === threadId) return prev;
        return {
          threadId,
          chat: chat ?? {},
          revision: prev?.threadId === threadId ? (prev.revision ?? 0) + 1 : 0,
        };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [index, busyIds]);

  function persistChat(threadId: string, chat: SavedChat) {
    saveLocalChat(threadId, chat);
    const meta = indexRef.current.threads.find((thread) => thread.id === threadId);
    if (meta) putThreadToServer(meta, chat);
  }

  /**
   * A reattached stream settled (turn boundary, park, or dead stream):
   * persist what it collected and remount the thread so useEveAgent
   * re-initializes from the complete event log and fresh session cursor.
   */
  function adoptResumedChat(threadId: string, chat: SavedChat) {
    resumeAttemptRef.current.set(threadId, chat.events?.length ?? 0);
    persistChat(threadId, chat);
    setActiveChat((prev) =>
      prev?.threadId === threadId
        ? { threadId, chat, revision: (prev.revision ?? 0) + 1 }
        : prev,
    );
  }

  // Sidebar search: titles match locally; from two characters the server's
  // message-content search joins in (debounced).
  useEffect(() => {
    const needle = searchQuery.trim();
    if (needle.length < 2) {
      setContentMatchIds(new Set());
      return;
    }
    const timer = setTimeout(() => {
      void fetch(`/api/threads/search?q=${encodeURIComponent(needle)}`)
        .then((response) => (response.ok ? response.json() : null))
        .then((body: { results?: { id: string }[] } | null) => {
          setContentMatchIds(new Set((body?.results ?? []).map((result) => result.id)));
        })
        .catch(() => undefined);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Cmd+K / Ctrl+K opens the navigation palette.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandPaletteOpen((prev) => !prev);
      }
    }
    const openCommands = () => setCommandPaletteOpen(true);
    window.addEventListener("myeve:commands", openCommands);
    window.addEventListener("keydown", onKeyDown);
    return () => { window.removeEventListener("keydown", onKeyDown); window.removeEventListener("myeve:commands", openCommands); };
  }, []);

  // Deep link from the /manage page: /?thread=<id> opens that thread. The
  // param is consumed once and stripped so reloads don't re-apply it.
  useEffect(() => {
    const url = new URL(window.location.href);
    const threadId = url.searchParams.get("thread");
    if (threadId === null) return;
    url.searchParams.delete("thread");
    window.history.replaceState(null, "", url.pathname + url.search);
    setIndex((prev) => ({ ...prev, activeId: threadId }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Back/forward between chat, goals, and any /manage section (we navigate with pushState so the
  // app, and especially the sidebar, never remounts).
  useEffect(() => {
    function onPopState() {
      setView(
        window.location.pathname.startsWith("/channels")
          ? "channels"
          : window.location.pathname.startsWith("/email")
          ? "email"
          : window.location.pathname.startsWith("/files")
            ? "files"
        : window.location.pathname.startsWith("/manage")
          ? "manage"
          : window.location.pathname.startsWith("/results")
            ? "results"
          : window.location.pathname.startsWith("/computer")
            ? "computer"
          : window.location.pathname.startsWith("/agents")
            ? "agents"
          : window.location.pathname.startsWith("/review")
            ? "review"
          : window.location.pathname.startsWith("/goals")
            ? "goals"
          : window.location.pathname.startsWith("/knowledge")
            ? "knowledge"
            : "chat",
      );
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const sections = sectionThreads(index.threads, searchQuery, contentMatchIds);

  function showView(next: MainView) {
    setSidebarOpen(false);
    setView(next);
    const path = next === "manage" ? "/manage" : next === "channels" ? "/channels" : next === "email" ? "/email" : next === "files" ? "/files" : next === "results" ? "/results" : next === "computer" ? "/computer" : next === "agents" ? "/agents" : next === "goals" ? "/goals" : next === "review" ? "/review" : next === "knowledge" ? "/knowledge" : "/chat";
    if (window.location.pathname !== path) {
      window.history.pushState(null, "", path);
    }
  }

  function showSystemStatus() {
    setSidebarOpen(false);
    setView("manage");
    if (window.location.pathname !== "/manage/system") {
      window.history.pushState(null, "", "/manage/system");
    }
  }

  function newThread() {
    const meta = newThreadMeta();
    // Seed the local chat so the new thread renders without a server probe.
    saveLocalChat(meta.id, {});
    setPendingDraft(null);
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
    showView("chat");
  }

  function startAgentChat(agent: import("@/lib/agents").AgentView) {
    const meta = { ...newThreadMeta(), title: `Chat with ${agent.name}`, renamed: true, agentId: agent.id, agentName: agent.name };
    saveLocalChat(meta.id, {});
    putThreadMetaToServer(meta);
    setPendingDraft(null);
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
    showView("chat");
  }

  function useSolutionPack(pack: SolutionPack) {
    const meta = { ...newThreadMeta(), title: `Use ${pack.name}`, renamed: true };
    saveLocalChat(meta.id, {});
    putThreadMetaToServer(meta);
    setPendingDraft({
      threadId: meta.id,
      text: `Use the ${pack.name} Solution Pack for this business Goal. Start by asking for the desired outcome, current business state, timeframe, known metrics, and constraints. Diagnose the narrowest current constraint before recommending work. Do not execute consequential actions without explicit owner approval.`,
    });
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
    showView("chat");
  }

  function startPromptThread(title: string, text: string, workSelection?: ChatWorkSelection) {
    const meta = { ...newThreadMeta(), title, renamed: true };
    saveLocalChat(meta.id, workSelection ? { workSelection } : {});
    putThreadMetaToServer(meta);
    setPendingDraft({ threadId: meta.id, text });
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
    showView("chat");
  }

  // A Work handoff opens a fresh conversation only after an owner-scoped read.
  // It never sends, resumes Work, or changes the context of existing history.
  useEffect(() => {
    if (!handoffWorkId) return;
    const abort = new AbortController();
    void fetch(`/api/chat-work?workId=${encodeURIComponent(handoffWorkId)}`, { cache: 'no-store', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]) })
      .then(async response => {
        if (!response.ok) throw Error('Work unavailable');
        const body = await response.json();
        const work = chatWorkOptions(body.works).find(item => item.id === handoffWorkId);
        if (!work || body.selectionAvailable === false) throw Error('Work unavailable');
        if (abort.signal.aborted) return;
        startPromptThread(work.title, '', {workId:work.id,title:work.title,intent:'observe'});
        const url = new URL(window.location.href);url.searchParams.delete('work');
        window.history.replaceState(null, '', url.pathname + url.search);
        setHandoffPending(false);
      }).catch(() => { if (!abort.signal.aborted) window.location.assign(`/work?kind=work&id=${encodeURIComponent(handoffWorkId)}`); });
    return () => abort.abort();
    // The immutable URL selection is consumed once; normal thread updates are unrelated.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handoffWorkId]);

  // A reviewed owner-UX handoff only prefills the existing composer; it never sends.
  const initialPromptConsumed = useRef(false);
  useEffect(() => {
    if (!initialPrompt || handoffWorkId || initialPromptConsumed.current) return;
    initialPromptConsumed.current = true;
    startPromptThread("Plan my work", initialPrompt);
    try { ownerSessionStorage.removeItem("myeve-owner-conversation-draft"); } catch { /* Optional draft cleanup. */ }
    // Consume once: startPromptThread intentionally uses the current thread state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt, handoffWorkId]);

  function useRole(role: RoleDefinition) {
    const meta: ThreadMeta = { ...newThreadMeta(), title: `Use ${role.name}`, renamed: true, roleId: role.id, roleName: role.name };
    saveLocalChat(meta.id, {});
    putThreadMetaToServer(meta);
    setPendingDraft(null);
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
    showView("chat");
  }

  function selectThread(id: string) {
    setPendingDraft(null);
    setIndex((prev) => ({ ...prev, activeId: id }));
    setSidebarOpen(false);
    showView("chat");
  }

  /** New thread seeded with history sliced from the active one (fork). */
  function forkThread(chat: SavedChat, draft?: string) {
    const source = indexRef.current.threads.find(
      (thread) => thread.id === indexRef.current.activeId,
    );
    const meta: ThreadMeta = {
      ...newThreadMeta(),
      title: source ? `Fork: ${source.title}`.slice(0, 80) : "Forked thread",
      agentId: source?.agentId,
      agentName: source?.agentName,
      roleId: source?.roleId,
      roleName: source?.roleName,
      // Protect the fork title from the auto-titling backfill.
      renamed: true,
    };
    const saved: SavedChat = { ...chat, savedAt: Date.now() };
    saveLocalChat(meta.id, saved);
    putThreadToServer(meta, saved);
    setPendingDraft(draft !== undefined ? { threadId: meta.id, text: draft } : null);
    setIndex((prev) => ({ activeId: meta.id, threads: [meta, ...prev.threads] }));
    setSidebarOpen(false);
  }

  function deleteThread(id: string) {
    setDeleteError(null);
    // Retain unsynced chat and drafts until the signed server confirms deletion.
    // A late response after an owner-boundary unmount cannot touch new storage.
    void deleteThreadOnServer(id).then((ok) => {
      if (!chatMountedRef.current) return;
      if (!ok) {
        setDeleteError("Conversation could not be deleted. Your messages and draft are still here.");
        return;
      }
      try {
        ownerLocalStorage.removeItem(chatKey(id));
        ownerLocalStorage.removeItem(`eve-web-draft:${id}`);
      } catch { /* Server confirmation is authoritative; stale cache can be reconciled. */ }
      setIndex((prev) => {
        const remaining = prev.threads.filter((thread) => thread.id !== id);
        if (remaining.length === 0) {
          const meta = newThreadMeta();
          return { activeId: meta.id, threads: [meta] };
        }
        return { activeId: prev.activeId === id ? [...remaining].sort((a, b) => b.updatedAt - a.updatedAt)[0].id : prev.activeId, threads: remaining };
      });
    });
  }

  function setThreadTitle(id: string, title: string) {
    setIndex((prev) => ({
      ...prev,
      threads: prev.threads.map((thread) =>
        thread.id === id && !thread.renamed && thread.title !== title
          ? { ...thread, title }
          : thread,
      ),
    }));
  }

  function touchThread(id: string, title?: string) {
    setIndex((prev) => ({
      ...prev,
      threads: prev.threads.map((thread) =>
        thread.id === id
          ? {
              ...thread,
              updatedAt: Date.now(),
              ...(title && !thread.renamed ? { title } : {}),
            }
          : thread,
      ),
    }));
  }

  function renameThread(id: string, rawTitle: string) {
    setEditingId(null);
    const current = indexRef.current.threads.find((thread) => thread.id === id);
    const title = rawTitle.replaceAll("\n", " ").trim().slice(0, 80);
    if (!current || title.length === 0 || title === current.title) return;
    // updatedAt stays put: renaming shouldn't move a thread between date groups.
    const meta: ThreadMeta = { ...current, title, renamed: true };
    setIndex((prev) => ({
      ...prev,
      threads: prev.threads.map((thread) => (thread.id === id ? meta : thread)),
    }));
    putThreadMetaToServer(meta);
  }

  function togglePin(id: string) {
    const current = indexRef.current.threads.find((thread) => thread.id === id);
    if (!current) return;
    // updatedAt stays put so unpinning returns the thread to its real spot.
    const meta: ThreadMeta = { ...current, pinned: !current.pinned };
    setIndex((prev) => ({
      ...prev,
      threads: prev.threads.map((thread) => (thread.id === id ? meta : thread)),
    }));
    putThreadMetaToServer(meta);
  }

  function setThreadBusy(id: string, busy: boolean) {
    setBusyIds((prev) => {
      if (prev.has(id) === busy) return prev;
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  if (handoffPending) return <p role="status" className="p-6">Opening your Work conversation…</p>;
  return (
    <div className="owner-conversation flex h-dvh w-full">
      <AlphaQualificationNotice />
      {sidebarOpen && (
        <div
          data-sidebar-backdrop
          className="fixed inset-0 z-30 bg-black/50 md:hidden"
          aria-hidden
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <aside
        ref={sidebarRef}
        aria-label="Conversations"
        data-chat-sidebar
        data-open={sidebarOpen ? "true" : undefined}
        className={cn(
          "fixed inset-y-0 start-0 z-40 invisible flex w-64 shrink-0 -translate-x-full flex-col overflow-hidden border-e border-kumo-hairline bg-kumo-elevated transition-transform duration-200 md:static md:visible md:translate-x-0",
          sidebarOpen && "visible translate-x-0",
        )}
      >
        <div role="navigation" aria-label="Main destinations" className="flex flex-wrap items-center justify-between gap-1 px-3 py-2.5">
          <button
            type="button"
            className="min-h-11 min-w-11 rounded-sm text-sm font-semibold hover:text-kumo-strong md:min-h-8"
            aria-label="Back to chat"
            title="Back to chat"
            onClick={() => showView("chat")}
          >
            {AGENT_NAME}
          </button>
          <Button data-sidebar-close variant="ghost" shape="square" icon={XIcon} aria-label="Close navigation"
            className="min-h-11 min-w-11 md:hidden" onClick={() => setSidebarOpen(false)} />
          {destinationAllowed("/manage") && <details className="w-full"><summary className="min-h-11 cursor-pointer py-3 text-xs text-kumo-default">Advanced tools</summary>
          <div className="flex flex-wrap items-center gap-1 [&>button]:min-h-11 [&>button]:min-w-11 md:[&>button]:min-h-8 md:[&>button]:min-w-8">
            {goalsIncluded && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={TargetIcon}
              aria-label="Goals"
              aria-pressed={view === "goals"}
              title="Goals and focus"
              className={cn(view === "goals" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "goals" ? "chat" : "goals")}
            />}
            {knowledgeIncluded && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={BrainIcon}
              aria-label="Knowledge"
              aria-pressed={view === "knowledge"}
              title="Knowledge and provenance"
              className={cn(view === "knowledge" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "knowledge" ? "chat" : "knowledge")}
            />}
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={TrayIcon}
              aria-label="Results"
              aria-pressed={view === "results"}
              title="Completed work and evidence"
              className={cn(view === "results" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => window.location.assign("/results")}
            />
            {destinationAllowed("/computer") && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={MonitorIcon}
              aria-label="Computer"
              aria-pressed={view === "computer"}
              title="Agent computer sessions"
              className={cn(view === "computer" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "computer" ? "chat" : "computer")}
            />}
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={UsersThreeIcon}
              aria-label="Agents"
              aria-pressed={view === "agents"}
              title="Persistent Agents"
              className={cn(view === "agents" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "agents" ? "chat" : "agents")}
            />
            {goalsIncluded && destinationAllowed("/review") && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={CalendarCheckIcon}
              aria-label="Review"
              aria-pressed={view === "review"}
              title="Daily brief and weekly review"
              className={cn(view === "review" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "review" ? "chat" : "review")}
            />}
            {destinationAllowed("/channels") && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={ChatsCircleIcon}
              aria-label="Channels"
              aria-pressed={view === "channels"}
              title="Email, Slack, iMessage, and push"
              className={cn(view === "channels" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "channels" ? "chat" : "channels")}
            />}
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={FilesIcon}
              aria-label="Files"
              aria-pressed={view === "files"}
              title="Files uploaded in chat"
              className={cn(view === "files" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "files" ? "chat" : "files")}
            />
            {destinationAllowed("/manage") && <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={GearSixIcon}
              aria-label="Manage"
              aria-pressed={view === "manage"}
              title="Manage: reminders, triggers, memory, connections, skills"
              className={cn(view === "manage" && "bg-kumo-tint text-kumo-strong")}
              onClick={() => showView(view === "manage" ? "chat" : "manage")}
            />}
            <Button
              variant="ghost"
              size="sm"
              shape="square"
              icon={PlusIcon}
              aria-label="New thread"
              title="New thread"
              onClick={newThread}
            />
          </div>
          </details>}
        </div>
        <Button variant="secondary" className="mx-3 mb-3 min-h-11" icon={PlusIcon} onClick={newThread}>New conversation</Button>
        {externalLinksAllowed && process.env.NEXT_PUBLIC_LINEAR_WORKSPACE_URL?.startsWith("https://linear.app/") && (
          <a href={process.env.NEXT_PUBLIC_LINEAR_WORKSPACE_URL} target="_blank" rel="noopener noreferrer"
            className="mx-3 mb-2 flex min-h-11 items-center justify-between rounded-md border border-kumo-hairline px-3 text-sm hover:bg-kumo-tint"
            aria-label="Open Linear workspace (opens in a new tab)">
            <span>Linear issues</span><span aria-hidden="true">↗</span>
          </a>
        )}
        <div className="px-2 pb-2">
          <div className="relative">
            <Input
              size="sm"
              value={searchQuery}
              placeholder="Search threads"
              aria-label="Search threads"
              className="w-full pe-7 ring-kumo-hairline"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                aria-label="Clear search"
                className="absolute end-1.5 top-1/2 -translate-y-1/2 text-kumo-subtle hover:text-kumo-default"
                onClick={() => setSearchQuery("")}
              >
                <XIcon className="size-3.5" />
              </button>
            )}
          </div>
        </div>
        <nav className="flex-1 overflow-y-auto px-2 pb-4">
          {sections.every((section) => section.threads.length === 0) && (
            <p className="px-2.5 py-2 text-xs text-kumo-subtle">No threads match.</p>
          )}
          {sections.map((section) => (
            <div key={section.label ?? "results"} className="pb-2">
              {section.label && (
                <p className="px-2.5 pt-2 pb-1 text-[11px] font-medium text-kumo-default">
                  {section.label}
                </p>
              )}
              <ul className="flex flex-col gap-0.5">
                {section.threads.map((thread) => (
                  <SidebarThread
                    key={thread.id}
                    thread={thread}
                    // The active-thread highlight and the gear highlight are
                    // Section buttons and active-thread highlighting are mutually exclusive.
                    active={view === "chat" && thread.id === index.activeId}
                    busy={busyIds.has(thread.id)}
                    unread={
                      thread.id !== index.activeId &&
                      // Before the first-sync seeding, nothing is unread; after
                      // it, a thread with no seen entry is a new arrival.
                      Object.keys(seenAt).length > 0 &&
                      thread.updatedAt > (seenAt[thread.id] ?? 0)
                    }
                    editing={editingId === thread.id}
                    onSelect={() => selectThread(thread.id)}
                    onStartRename={() => setEditingId(thread.id)}
                    onRename={(title) => renameThread(thread.id, title)}
                    onCancelRename={() => setEditingId(null)}
                    onTogglePin={() => togglePin(thread.id)}
                    onDelete={() => {
                      setThreadToDelete(thread);
                      setDeleteDialogOpen(true);
                    }}
                  />
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </aside>

      {view === "channels" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button variant="ghost" size="sm" shape="square" icon={SidebarSimpleIcon} className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden" aria-label="Open threads" data-sidebar-toggle onClick={() => setSidebarOpen(true)} />
          <div className="w-full px-4 py-6 sm:px-6 lg:px-8"><ChannelsWorkspace pushStatus={push.status} onTogglePush={push.toggle} /></div>
        </main>
      ) : view === "email" ? (
        <EmailClient onOpenSidebar={() => setSidebarOpen(true)} />
      ) : view === "files" ? (
        <FilesPage
          onOpenSidebar={() => setSidebarOpen(true)}
          onBack={() => showView("chat")}
          onOpenThread={selectThread}
        />
      ) : view === "results" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button variant="ghost" size="sm" shape="square" icon={SidebarSimpleIcon} className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden" aria-label="Open threads" data-sidebar-toggle onClick={() => setSidebarOpen(true)} />
          <div className="w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8"><ResultsPanel onStartPrompt={startPromptThread} /></div>
        </main>
      ) : view === "computer" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button variant="ghost" size="sm" shape="square" icon={SidebarSimpleIcon} className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden" aria-label="Open threads" data-sidebar-toggle onClick={() => setSidebarOpen(true)} />
          <div className="w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"><ComputerWorkspace /></div>
        </main>
      ) : view === "knowledge" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button variant="ghost" size="sm" shape="square" icon={SidebarSimpleIcon} className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden" aria-label="Open threads" data-sidebar-toggle onClick={() => setSidebarOpen(true)} />
          <div className="w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8"><KnowledgePanel /></div>
        </main>
      ) : view === "agents" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button variant="ghost" size="sm" shape="square" icon={SidebarSimpleIcon} className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden" aria-label="Open threads" data-sidebar-toggle onClick={() => setSidebarOpen(true)} />
          <div className="w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8"><AgentsPanel onStartChat={startAgentChat} onUseRole={useRole} onUseSolutionPack={useSolutionPack} /></div>
        </main>
      ) : view === "review" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={SidebarSimpleIcon}
            className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden"
            aria-label="Open threads"
            data-sidebar-toggle
            onClick={() => setSidebarOpen(true)}
          />
          <div className="w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
            <ReviewPanel />
          </div>
        </main>
      ) : view === "goals" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={SidebarSimpleIcon}
            className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden"
            aria-label="Open threads"
            data-sidebar-toggle
            onClick={() => setSidebarOpen(true)}
          />
          <div className="w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
            <GoalsPanel />
          </div>
        </main>
      ) : view === "manage" ? (
        <main className="relative h-dvh min-w-0 flex-1 overflow-y-auto">
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={SidebarSimpleIcon}
            className="absolute start-2 top-2 z-20 min-h-11 min-w-11 md:hidden"
            aria-label="Open threads"
            data-sidebar-toggle
            onClick={() => setSidebarOpen(true)}
          />
          <div className="w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
            <header className="mb-5 ps-8 md:ps-0">
              <h1 className="text-xl font-semibold tracking-tight">Manage</h1>
              <p className="text-sm text-kumo-subtle">
                Configure what {AGENT_NAME} knows, connects to, and handles for you.
              </p>
            </header>
            <ManagePanel onOpenThread={selectThread} onStartAgentChat={startAgentChat} onUseRole={useRole} onUseSolutionPack={useSolutionPack} onStartPrompt={startPromptThread} />
          </div>
        </main>
      ) : activeChat && activeChat.threadId === index.activeId ? (
        <ChatThread
          key={`${index.activeId}:${activeChat.revision ?? 0}:${conflictedThreadIds.has(index.activeId)}`}
          threadId={index.activeId}
          ownerConflict={conflictedThreadIds.has(index.activeId)}
          onNewThread={newThread}
          agentId={index.threads.find((thread) => thread.id === index.activeId)?.agentId}
          agentName={index.threads.find((thread) => thread.id === index.activeId)?.agentName ?? AGENT_NAME}
          roleId={index.threads.find((thread) => thread.id === index.activeId)?.roleId}
          roleName={index.threads.find((thread) => thread.id === index.activeId)?.roleName}
          initialChat={activeChat.chat}
          initialDraft={
            pendingDraft?.threadId === index.activeId ? pendingDraft.text : undefined
          }
          onDraftChange={text => setPendingDraft({threadId:index.activeId,text})}
          composerFocus={focusedComposerThread}
          onComposerFocus={element => { focusedComposerThread.current = element ? { threadId: index.activeId, start: element.selectionStart, end: element.selectionEnd, direction: element.selectionDirection } : null; }}
          onTitle={(title) => setThreadTitle(index.activeId, title)}
          onActivity={(title) => touchThread(index.activeId, title)}
          onPrepareSend={async () => {
            const meta = indexRef.current.threads.find((thread) => thread.id === index.activeId);
            if (!meta || !await saveThreadForCurrentOwner(meta.id, threadMetaBody(meta))) {
              throw new Error("Your conversation could not be saved. Your draft is still here; try again.");
            }
          }}
          onPersist={(chat) => persistChat(index.activeId, chat)}
          onBusyChange={(busy) => setThreadBusy(index.activeId, busy)}
          onOpenSidebar={() => setSidebarOpen(true)}
          onFork={forkThread}
          commands={commands}
          model={model}
          models={models}
          onModelChange={selectModel}
          reasoning={reasoning}
          onReasoningChange={selectReasoning}
          capabilityNotice={capabilityNotice}
          onReviewSystem={showSystemStatus}
          allowResume={
            !conflictedThreadIds.has(index.activeId) && resumeAttemptRef.current.get(index.activeId) !==
            (activeChat.chat.events?.length ?? 0)
          }
          onResumed={(chat) => adoptResumedChat(index.activeId, chat)}
        />
      ) : (
        <main className="flex h-dvh min-w-0 flex-1 items-center justify-center text-kumo-subtle">
          <Loader size={20} />
        </main>
      )}

      <CommandPalette
        open={commandPaletteOpen}
        onClose={() => setCommandPaletteOpen(false)}
        threads={[...index.threads]
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .map((thread) => ({ id: thread.id, title: thread.title, updatedAt: thread.updatedAt }))}
        onSelectThread={selectThread}
        onNewChat={newThread}
        onOpenGoals={() => showView("goals")}
        onOpenReview={() => showView("review")}
        goalsAvailable={goalsIncluded}
        onOpenManage={() => showView("manage")}
        pushStatus={push.status}
        onTogglePush={push.toggle}
      />

      {deleteError && (
        <div role="alert" className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-sm rounded-xl border border-kumo-danger/30 bg-kumo-elevated p-3 text-sm shadow-lg">
          {deleteError}
          <button
            className="ms-2 underline"
            onClick={() => setDeleteError(null)}
          >
            Dismiss
          </button>
        </div>
      )}
      <Dialog.Root open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <Dialog size="base" className="p-6">
          <Dialog.Title>Delete thread?</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            &ldquo;{threadToDelete?.title}&rdquo; and its local history will be removed. This
            can&rsquo;t be undone.
          </Dialog.Description>
          <div className="mt-6 flex justify-end gap-2">
            <Dialog.Close
              render={(props) => (
                <Button variant="secondary" size="sm" {...props}>
                  Cancel
                </Button>
              )}
            />
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                if (threadToDelete) deleteThread(threadToDelete.id);
                setDeleteDialogOpen(false);
              }}
            >
              Delete
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}

function SidebarThread({
  thread,
  active,
  busy,
  unread,
  editing,
  onSelect,
  onStartRename,
  onRename,
  onCancelRename,
  onTogglePin,
  onDelete,
}: {
  thread: ThreadMeta;
  active: boolean;
  busy: boolean;
  unread: boolean;
  editing: boolean;
  onSelect: () => void;
  onStartRename: () => void;
  onRename: (title: string) => void;
  onCancelRename: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}) {
  // Escape should cancel, not commit; the flag stops the blur commit that
  // follows when the input unmounts.
  const cancelledRef = useRef(false);

  if (editing) {
    return (
      <li>
        <input
          autoFocus
          defaultValue={thread.title}
          aria-label="Thread title"
          className="w-full rounded-md bg-kumo-base px-2.5 py-2 text-sm text-kumo-default ring ring-kumo-focus outline-none"
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              onRename(event.currentTarget.value);
            } else if (event.key === "Escape") {
              cancelledRef.current = true;
              onCancelRename();
            }
          }}
          onBlur={(event) => {
            if (cancelledRef.current) {
              cancelledRef.current = false;
              return;
            }
            onRename(event.currentTarget.value);
          }}
        />
      </li>
    );
  }

  return (
    <li className="group/thread relative">
      <button
        type="button"
        onClick={onSelect}
        className={cn(
          // ps-4 leaves room for the busy/unread dot, which hangs to the
          // start of the title and would otherwise clip at the sidebar edge.
          "w-full rounded-md py-1.5 pe-8 ps-4 text-start group-hover/thread:bg-kumo-tint",
          active && "bg-kumo-tint text-kumo-strong",
        )}
      >
        <span className="relative flex items-center">
          {(busy || unread) && (
            <span
              className={cn(
                "absolute -start-1 size-1.5 shrink-0 -translate-x-full rounded-full bg-kumo-brand rtl:translate-x-full",
                busy && "animate-pulse",
              )}
              role="status"
              aria-label={busy ? "Turn in progress" : "Unread activity"}
            />
          )}
          <span className={cn("truncate text-sm", unread && "font-medium text-kumo-strong")}>
            {thread.title}
          </span>
          {thread.origin === "reminder" && (
            <AlarmIcon
              className="ms-1.5 size-3 shrink-0 text-kumo-subtle"
              aria-label="Started by a reminder"
            />
          )}
          {thread.origin === "webhook" && (
            <LightningIcon
              className="ms-1.5 size-3 shrink-0 text-kumo-subtle"
              aria-label="Started by a webhook"
            />
          )}
        </span>
        <span className="block text-xs text-kumo-default">
          {formatThreadDate(thread.updatedAt)}
        </span>
      </button>
      <div className="absolute end-1 top-1/2 flex -translate-y-1/2 items-center rounded-md bg-kumo-tint opacity-0 focus-within:opacity-100 group-hover/thread:opacity-100">
        <Button
          variant="ghost"
          size="sm"
          shape="square"
          icon={thread.pinned ? PushPinSlashIcon : PushPinIcon}
          aria-label={thread.pinned ? `Unpin ${thread.title}` : `Pin ${thread.title}`}
          onClick={onTogglePin}
        />
        <Button
          variant="ghost"
          size="sm"
          shape="square"
          icon={PencilSimpleIcon}
          aria-label={`Rename ${thread.title}`}
          onClick={onStartRename}
        />
        <Button
          variant="ghost"
          size="sm"
          shape="square"
          icon={TrashIcon}
          aria-label={`Delete ${thread.title}`}
          onClick={onDelete}
        />
      </div>
    </li>
  );
}

function ChatThread({
  threadId,
  ownerConflict,
  onNewThread,
  agentId,
  agentName,
  roleId,
  roleName,
  initialChat: savedInitialChat,
  initialDraft,
  onDraftChange,
  composerFocus,
  onComposerFocus,
  onTitle,
  onActivity,
  onPrepareSend,
  onPersist,
  onBusyChange,
  onOpenSidebar,
  onFork,
  commands,
  model,
  models,
  onModelChange,
  reasoning,
  onReasoningChange,
  capabilityNotice,
  onReviewSystem,
  allowResume,
  onResumed,
}: {
  threadId: string;
  ownerConflict: boolean;
  onNewThread: () => void;
  agentId?: string;
  agentName: string;
  roleId?: string;
  roleName?: string;
  initialChat: SavedChat;
  /** Composer prefill, used when a fork was started from an edit. */
  initialDraft?: string;
  onDraftChange: (text:string) => void;
  composerFocus: { current: ComposerFocus | null };
  onComposerFocus: (element: HTMLTextAreaElement | null) => void;
  onTitle: (title: string) => void;
  onActivity: (title?: string) => void;
  onPrepareSend: () => Promise<void>;
  onPersist: (chat: SavedChat) => void;
  onBusyChange: (busy: boolean) => void;
  onOpenSidebar: () => void;
  /** Creates a new thread seeded with `chat`, optionally prefilling the composer. */
  onFork: (chat: SavedChat, draft?: string) => void;
  commands: SlashCommand[];
  model: string;
  models: ModelOption[];
  onModelChange: (id: string) => void;
  reasoning: ReasoningId;
  onReasoningChange: (id: ReasoningId) => void;
  capabilityNotice: CapabilityNoticeState;
  onReviewSystem: () => void;
  /** Gate on the interrupted-turn stream reattach (one attempt per visit). */
  allowResume: boolean;
  /** A reattached stream settled; remount me with the merged chat. */
  onResumed: (chat: SavedChat) => void;
}) {
  const [initialChat] = useState(() => reconcileChatSession(savedInitialChat));
  const externalLinksAllowed = useExternalLinksAllowed();
  const [workSelection, setWorkSelection] = useState(initialChat.workSelection);
  const workSelectionRef = useRef(workSelection);
  const [workContextLocked, setWorkContextLocked] = useState(
    initialChat.workContextLocked === true || !!initialChat.session || !!initialChat.events?.length,
  );
  const workContextLockedRef = useRef(workContextLocked);
  function workContext() {
    return { workSelection: workSelectionRef.current, workContextLocked: workContextLockedRef.current };
  }
  function conversationHeaders() {
    return {
      "x-myeve-thread-id": threadId,
      ...(agentId ? { "x-myeve-agent-id": agentId } : {}),
      ...(roleId ? { "x-myeve-role-id": roleId } : {}),
      ...chatWorkHeaders(workSelectionRef.current),
    };
  }
  const activeLabel = roleName ?? agentName;
  const draftKey = `eve-web-draft:${threadId}`;
  const [storedDraft, setDraftState] = useState(() => {
    if (initialDraft !== undefined) return initialDraft;
    try { return ownerLocalStorage.getItem(draftKey) ?? ""; } catch { return ""; }
  });
  // A transcript refresh can prepare a replacement while the current composer
  // is still receiving input. Prefer the parent's latest draft over the value
  // captured when that replacement first rendered.
  const draft = initialDraft ?? storedDraft;
  const draftRef = useRef(draft);
  useLayoutEffect(() => { draftRef.current = draft; }, [draft]);
  const [composerReady, setComposerReady] = useState(false);
  // Complete readiness and focus restoration before the browser can deliver
  // another keystroke to a replacement composer. SSR stays disabled until mount.
  useLayoutEffect(() => setComposerReady(true), []);
  // Server reconciliation may remount this thread while the owner is typing.
  // Keep the composer in the existing owner-partitioned local store.
  function setDraft(next: string | ((previous: string) => string)) {
    const value = typeof next === "function" ? next(draftRef.current) : next;
    draftRef.current = value;
    try {
      if (value) ownerLocalStorage.setItem(draftKey, value);
      else ownerLocalStorage.removeItem(draftKey);
    } catch { /* The mounted composer still retains the draft if storage is full. */ }
    setDraftState(value);
    onDraftChange(value);
  }
  const composerRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const savedFocus = composerFocus.current, composer = composerRef.current;
    if (composerReady && composer && savedFocus?.threadId === threadId) {
      composer.focus({ preventScroll: true });
      composer.setSelectionRange(savedFocus.start, savedFocus.end, savedFocus.direction);
    }
  }, [composerReady, composerFocus, threadId]);
  // One-turn transcript context for threads forked from a message: eve
  // sessions are append-only, so the fork starts a fresh session and this
  // rides along on its first send only.
  const forkContextRef = useRef(initialChat.forkContext);

  // Attachments staged in the composer, sent with the next message.
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  // Shown once after a mid-turn reload where the stream was unreachable.
  const { show: reattachNote, clear: clearReattachNote } = useReattachNotice(initialChat.reattachIncomplete);
  const uploadInProgress = useRef(false);
  const preparingSend = useRef(false);
  const [savingConversation, setSavingConversation] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  // dragenter/dragleave fire for every child; count to avoid overlay flicker.
  const dragDepth = useRef(0);

  // Slash-command palette state.
  const [paletteIndex, setPaletteIndex] = useState(0);
  const [paletteDismissed, setPaletteDismissed] = useState(false);

  // Voice input.
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const speechSupported = useMemo(() => getSpeechRecognition() !== null, []);

  // Interrupted-turn recovery: when the saved chat ends mid-turn (the user
  // switched threads or reloaded while the agent was replying), reattach to
  // the durable session's stream and catch up live. null means no reattach;
  // an array collects the replayed/live events until the turn settles.
  const [resumedEvents, setResumedEvents] = useState<readonly SavedChatEvent[] | null>(
    () => (!ownerConflict && allowResume && initialChat.session?.sessionId && (initialChat.events ?? []).some(isEve27Event) ? [] : null),
  );
  const resuming = resumedEvents !== null;

  // Mirror of the authoritative stream, kept by the store callbacks rather
  // than render effects so persistence keeps working after this component
  // unmounts (the store finishes the turn in the background).
  const liveRef = useRef<{
    events: SavedChatEvent[];
    session: ClientSessionState | undefined;
    timer: ReturnType<typeof setTimeout> | undefined;
  }>({ events: [...(initialChat.events ?? [])], session: initialChat.session, timer: undefined });

  function persistLive() {
    const live = liveRef.current;
    clearTimeout(live.timer);
    live.timer = undefined;
    onPersist(reconcileChatSession({ events: [...live.events], session: live.session, ...workContext() }));
  }

  const history = useRef(separateChatHistory(initialChat.events ?? [], initialChat.session?.sessionId)).current;
  const archived = useMemo(() => archiveMessages(history.archive), [history]);
  const agent = useEveAgent({
    headers: conversationHeaders,
    initialEvents: history.current,
    followWhile: view => activeTurn(view) !== undefined,
    initialSession: ownerConflict || (history.archive.length && !history.current.length) ? undefined : initialChat.session,
    // Ride the selected gateway model (and reasoning effort, when set) along
    // with every turn; the agent's dynamic model resolver reads them from the
    // turn's client context. clientTime gives the agent the exact minute
    // without a system-prompt clock (which would bust the prompt cache every
    // turn). Forked threads also carry their source transcript on the first
    // turn.
    prepareSend: (input) => {
      chatWorkHeaders(workSelectionRef.current);
      workContextLockedRef.current = true;
      setWorkContextLocked(true);
      persistLive();
      const forkedThreadTranscript = forkContextRef.current;
      forkContextRef.current = undefined;
      return {
        ...input,
        clientContext: {
          eveWebModel: model,
          webThreadId: threadId,
          ...(agentId ? { myeveAgentId: agentId } : {}),
          ...(roleId ? { myeveRoleId: roleId } : {}),
          ...(reasoning !== "default" ? { eveWebReasoning: reasoning } : {}),
          clientTime: new Date().toLocaleString("en-CA", {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
            timeZoneName: "short",
          }),
          ...(forkedThreadTranscript !== undefined ? { forkedThreadTranscript } : {}),
        },
      };
    },
    // Persist through the turn so an interruption (thread switch, reload)
    // never loses the conversation: immediately when the user message lands
    // and at the turn boundary, debounced between deltas. Runs even after
    // unmount, so a backgrounded turn keeps writing through to storage.
    onEvent(event) {
      const live = liveRef.current;
      live.events.push(event);
      if (event.type === "delivery.consumed" || isCurrentTurnBoundaryEvent(event)) {
        persistLive();
      } else {
        clearTimeout(live.timer);
        live.timer = setTimeout(persistLive, 800);
      }
      // Clear the sidebar busy dot when a backgrounded turn settles; the
      // mounted case is handled by the isBusy effect below.
      if (isCurrentTurnBoundaryEvent(event)) onBusyChange(false);
    },
    // Fires at turn boundaries; keeps the mirror's cursor fresh for the
    // final flush even when this component is already unmounted.
    onSessionChange(session) {
      liveRef.current.session = session;
    },
    onFinish(snapshot) {
      clearTimeout(liveRef.current.timer);
      const chat = reconcileChatSession({ events: [...history.archive, ...snapshot.events], session: snapshot.session, ...workContext() });
      liveRef.current = { events: [...chat.events], session: chat.session, timer: undefined };
      onPersist(chat);
      onActivity();
    },
  });

  // The store only reports the session cursor at turn boundaries, so mirror
  // it from the snapshot on every render and flush once the sessionId first
  // exists (right after the first stream event). A mid-turn save without the
  // sessionId would be unrecoverable - reattaching needs the id.
  if (agent.session?.sessionId !== undefined) liveRef.current.session = agent.session;
  const persistedSessionId = useRef<string | undefined>(initialChat.session?.sessionId);
  useEffect(() => {
    const sessionId = agent.session?.sessionId;
    if (sessionId === undefined || persistedSessionId.current === sessionId) return;
    persistedSessionId.current = sessionId;
    persistLive();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.session?.sessionId]);

  // Reattach to an interrupted turn: replay the session stream from the
  // events we already have, render and persist as it advances, and settle at
  // the turn boundary (or a human-input park, which the normal composer path
  // handles after the remount that onResumed triggers).
  useEffect(() => {
    if (!resuming) return;
    const controller = new AbortController();
    const base = initialChat.events ?? [];
    const collected: SessionStreamEvent[] = [];
    let persistTimer: ReturnType<typeof setTimeout> | undefined;
    (async () => {
      const client = new Client({ baseUrl: window.location.origin, headers: conversationHeaders });
      const session = client.sessions.attach(initialChat.session!.sessionId, initialChat.session!);
      let streamUnavailable = false;
      try {
        const collect = (event: SessionStreamEvent) => {
          collected.push(event);
          setResumedEvents([...collected]);
          clearTimeout(persistTimer);
          persistTimer = setTimeout(() => {
            onPersist(reconcileChatSession({ events: [...base, ...collected], session: session.state, ...workContext() }));
          }, 800);
        };
        // A clean saved boundary can still be behind the durable session
        // (another tab or a previous interrupted send advanced it). Catch up
        // before allowing a new send, rather than replaying it as the new turn.
        for await (const event of session.stream({ follow: false, signal: controller.signal })) {
          collect(event);
        }
        if (isInterruptedChat({ events: [...base, ...collected], session: session.state })) {
          for await (const event of session.stream({ signal: controller.signal })) {
            collect(event);
            if (isCurrentTurnBoundaryEvent(event) || event.type === "turn.paused") break;
          }
        }
      } catch {
        // Stream unavailable (network, pruned session): settle with what we
        // have; the attempt guard keeps this from looping.
        streamUnavailable = true;
      }
      if (controller.signal.aborted) return;
      clearTimeout(persistTimer);
      onBusyChange(false);
      onActivity();
      onResumed({
        events: [...base, ...collected],
        session: session.state,
        ...workContext(),
        // Flag incomplete reattach so the UI can warn the user.
        reattachIncomplete: streamUnavailable,
      });
    })();
    return () => {
      controller.abort();
      clearTimeout(persistTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While reattached, render the merged log through the same reducer the
  // agent store uses, so the view is indistinguishable from a live turn.
  const events = useMemo(
    () => (resumedEvents === null ? [...history.archive, ...agent.events] : [...(initialChat.events ?? []), ...resumedEvents]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agent.events, resumedEvents],
  );
  const messages = useMemo(() => [...archived, ...(resumedEvents === null ? agent.messages
    : conversationOf([...history.current, ...resumedEvents.filter(isEve27Event)]).messages)],
    [agent.messages, archived, history, resumedEvents]);
  const failedTurn = useMemo(() => latestTurnFailed(events), [events]);
  const contextLimit = useMemo(() => latestTurnContextLimit(events), [events]);
  const accountingFence = useMemo(()=>JSON.stringify(events.findLast(event=>event.type==="turn.failed" || (event.type === "turn.settled" && event.data.outcome === "failed"))??{}).includes("EXTERNAL_ALPHA_SHARED_FENCED"),[events]);

  // Backfill titles for threads restored from storage (e.g. the migrated
  // pre-threads chat) whose meta still has the placeholder title.
  useEffect(() => {
    const title = deriveTitle(agent.messages);
    if (title) onTitle(title);
    // Intentionally run once per mounted thread.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isBusy = resuming || agent.status === "resuming" || agent.status === "busy";

  // Report turn activity up so the sidebar can dot busy threads. Deliberately
  // not cleared on unmount: a turn keeps running server-side when the user
  // switches threads, and revisiting the thread resolves the real status.
  useEffect(() => {
    onBusyChange(isBusy);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBusy]);

  // Per-turn cost/token totals from step.completed events, keyed by turnId so
  // each assistant reply can show what it cost.
  const usageByTurn = useMemo(() => {
    const map = new Map<string, TurnUsage>();
    for (const event of events) {
      if (event.type !== "step.completed" && event.type !== "usage.recorded") continue;
      const turnId = event.scope?.turnId ?? ("turnId" in event.data ? event.data.turnId : undefined);
      if (typeof turnId !== "string" || !turnId) continue;
      const usage = event.data.usage;
      if (!usage) continue;
      const entry = map.get(turnId) ?? {
        costUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      entry.costUsd += usage.costUsd ?? 0;
      entry.inputTokens += usage.inputTokens ?? 0;
      entry.outputTokens += usage.outputTokens ?? 0;
      entry.cacheReadTokens += usage.cacheReadTokens ?? 0;
      entry.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
      map.set(turnId, entry);
    }
    return map;
  }, [events]);

  const threadUsage = useMemo(() => {
    const total: TurnUsage = {
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    for (const usage of usageByTurn.values()) {
      total.costUsd += usage.costUsd;
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
      total.cacheReadTokens += usage.cacheReadTokens;
      total.cacheWriteTokens += usage.cacheWriteTokens;
    }
    return total;
  }, [usageByTurn]);

  async function addFiles(files: Iterable<File>) {
    if (ownerConflict) return;
    if (uploadInProgress.current) return;
    setUploadError(null);
    const additions: PendingAttachment[] = [];
    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setUploadError("Each attachment must be 20 MB or smaller.");
        continue;
      }
      try {
        additions.push({
          id: browserRandomId(),
          file,
          name: file.name || "pasted-file",
          mediaType: file.type || "application/octet-stream",
          size: file.size,
          dataUrl: await readFileAsDataUrl(file),
        });
      } catch {
        setUploadError("This attachment could not be read. Choose a file and try again.");
      }
    }
    if (additions.length > 0) {
      setAttachments((prev) => [...prev, ...additions]);
      composerRef.current?.focus();
    }
  }

  function removeAttachment(id: string) {
    setAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
  }

  // The palette opens while the draft is a single line starting with "/".
  const paletteQuery =
    draft.startsWith("/") && !draft.includes("\n") ? draft.slice(1) : null;
  const paletteCommands =
    paletteQuery !== null && !paletteDismissed ? filterCommands(commands, paletteQuery) : [];
  const paletteOpen = paletteCommands.length > 0;
  const activePaletteIndex = Math.min(paletteIndex, paletteCommands.length - 1);

  function applyCommand(command: SlashCommand) {
    setDraft(command.prompt);
    setPaletteIndex(0);
    composerRef.current?.focus();
  }

  function toggleVoice() {
    if (listening) {
      recognitionRef.current?.stop();
      return;
    }
    const Recognition = getSpeechRecognition();
    if (!Recognition) return;
    const recognition = new Recognition();
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = navigator.language || "en-US";
    recognition.onresult = (event) => {
      let transcript = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) transcript += result[0].transcript;
      }
      const text = transcript.trim();
      if (text.length === 0) return;
      setDraft((prev) => (prev.trim().length > 0 ? `${prev.trimEnd()} ${text}` : text));
    };
    recognition.onend = () => {
      setListening(false);
      recognitionRef.current = null;
    };
    recognitionRef.current = recognition;
    setListening(true);
    recognition.start();
  }

  // Stop the microphone if the user switches threads mid-dictation.
  useEffect(() => {
    return () => recognitionRef.current?.stop();
  }, []);

  async function sendDraft() {
    if (ownerConflict) return;
    const text = draft.trim();
    if ((text.length === 0 && attachments.length === 0) || isBusy || uploadInProgress.current || preparingSend.current) return;
    preparingSend.current = true;
    setSavingConversation(true);
    setUploadError(null);
    try { await onPrepareSend(); }
    catch {
      setUploadError("Your conversation could not be saved. Your draft is still here; try again.");
      return;
    } finally {
      preparingSend.current = false;
      setSavingConversation(false);
    }
    const staged = attachments;
    let message: EveMessageContent = text;
    setUploadError(null);
    clearReattachNote();
    recognitionRef.current?.stop();
    if (staged.length > 0) {
      uploadInProgress.current = true;
      setUploading(true);
      try {
        const batch = inspectChatUploads(await Promise.allSettled(staged.map(
          (attachment) => attachment.uploaded ?? persistChatUpload(threadId, attachment),
        )));
        // Preserve successful identities so retry never creates a second copy.
        setAttachments(staged.map((attachment, index) => ({
          ...attachment, uploaded: batch.files[index],
        })));
        if (!batch.complete) throw new Error("Upload incomplete");
        const parts = await Promise.all(batch.files.map(async (file) => {
          // Read through the same owner-authorized path used by Files. The
          // private storage URL and credentials never enter the transcript.
          const response = await fetch(file.contentUrl);
          if (!response.ok) throw new Error("File unavailable");
          const bytes = await response.blob();
          return {
            type: "file" as const,
            data: await readFileAsDataUrl(new File([bytes], file.filename, { type: file.mediaType })),
            mediaType: file.mediaType,
            filename: file.filename,
          };
        }));
        message = [
          { type: "text", text: [text, ...batch.files.map((file) =>
            `Attached file reference: ${file.id} (${file.contentUrl})`,
          )].filter(Boolean).join("\n\n") },
          ...parts,
        ];
      } catch {
        setUploadError("Attachment upload or retrieval failed. Your draft is saved here; try again.");
        return;
      } finally {
        uploadInProgress.current = false;
        setUploading(false);
      }
    }
    setDraft("");
    setAttachments([]);
    const titleSource = text.length > 0 ? text : (staged[0]?.name ?? "Attachment");
    onActivity(messages.length === 0 ? toThreadTitle(titleSource) : undefined);
    void agent.send(message);
  }

  async function stopTurn() {
    setStopError(null);
    // During a reattached turn the agent store is idle; the session id from
    // the saved cursor targets the running turn instead.
    const sessionId = agent.session?.sessionId ?? initialChat.session?.sessionId;
    if (!resuming) {
      await performCancelTurn(() => agent.cancel(), setStopError);
    } else if (sessionId) {
      await performCancelTurn(async () => {
        const response = await fetch(`/eve/v1/session/${sessionId}/cancel`, { method: "POST", headers: conversationHeaders() });
        if (!response.ok) throw new Error("Cancel request returned an error.");
      }, setStopError);
    }
  }

  function respondToInput(requestId: string, optionId: string) {
    if (ownerConflict) return;
    void agent.respond([{ interactionId: requestId, optionId }]);
  }

  function editMessage(text: string) {
    setDraft(text);
    composerRef.current?.focus();
  }

  async function retryMessage(text: string) {
    if (ownerConflict) return;
    if (isBusy || text.length === 0 || preparingSend.current) return;
    preparingSend.current = true;
    setSavingConversation(true);
    setUploadError(null);
    try { await onPrepareSend(); }
    catch {
      setUploadError("Your conversation could not be saved. Try again when it is available.");
      return;
    } finally { preparingSend.current = false; setSavingConversation(false); }
    onActivity();
    void agent.send(text);
  }

  /** Re-asks the last user message on the same session (fresh reply, and a
   * different model if one was just picked). */
  function regenerateLastReply() {
    const lastUser = messages.findLast((message) => message.role === "user");
    if (!lastUser) return;
    retryMessage(messageText(lastUser));
  }

  /** Plain-text transcript of `messages` for the fork's client context. */
  function buildTranscript(messages: readonly EveMessage[]): string | undefined {
    const lines = messages
      .map((message) => {
        const text = messageText(message);
        return text.length > 0
          ? `${message.role === "user" ? OWNER_NAME : activeLabel}: ${text}`
          : null;
      })
      .filter((line): line is string => line !== null);
    if (lines.length === 0) return undefined;
    const transcript = lines.join("\n\n");
    // Keep the context message bounded; the tail is the relevant part.
    return transcript.length > 8000 ? `…${transcript.slice(-8000)}` : transcript;
  }

  /**
   * Starts a new thread carrying history up to `message`. eve sessions are
   * append-only, so the fork replays the sliced event log for display and
   * starts a fresh session; `buildTranscript` output rides the first send so
   * the agent knows the carried history.
   *
   * `includeTurn` keeps the whole turn containing the message (fork from an
   * assistant reply); without it history stops before that turn (edit &
   * resend of a user message, whose old reply shouldn't come along).
   */
  function forkFromMessage(message: EveMessage, includeTurn: boolean, draftText?: string) {
    const turnId = message.metadata?.turnId;
    let sliced: readonly SavedChatEvent[] = events;
    if (turnId !== undefined) {
      const matches = (event: SavedChatEvent) =>
        "data" in event &&
        (event.scope?.turnId ?? (event.data as { turnId?: string } | undefined)?.turnId) === turnId;
      if (includeTurn) {
        const last = events.findLastIndex(matches);
        if (last >= 0) sliced = events.slice(0, last + 1);
      } else {
        const first = events.findIndex(matches);
        sliced = first >= 0 ? events.slice(0, first) : events;
      }
    }

    const messageIndex = messages.findIndex((entry) => entry.id === message.id);
    const carried =
      messageIndex >= 0
        ? messages.slice(0, includeTurn ? messageIndex + 1 : messageIndex)
        : messages;

    onFork({ events: sliced, forkContext: buildTranscript(carried), ...workContext() }, draftText);
  }

  const hasMessages = messages.length > 0;
  const lastUserId = messages.findLast((message) => message.role === "user")?.id;
  const lastAssistantId = messages.findLast(
    (message) => message.role === "assistant",
  )?.id;
  // Keep the thinking indicator up until the reply has something to show;
  // reasoning models can stream for a while before any visible output.
  const lastMessage = messages.at(-1);
  const showThinking =
    isBusy && (lastMessage?.role !== "assistant" || !hasVisibleParts(lastMessage));

  return (
    <main
      className="relative flex h-dvh min-w-0 flex-1 flex-col"
      onDragEnter={(event) => {
        if (![...event.dataTransfer.types].includes("Files")) return;
        event.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(event) => {
        if ([...event.dataTransfer.types].includes("Files")) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (![...event.dataTransfer.types].includes("Files")) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(event) => {
        if (![...event.dataTransfer.types].includes("Files")) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        void addFiles(event.dataTransfer.files);
      }}
    >
      <h1 className="sr-only">{activeLabel}</h1>
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-kumo-canvas/80 backdrop-blur-sm">
          <div className="flex items-center gap-2 rounded-xl border-2 border-dashed border-kumo-interact px-8 py-6 text-sm font-medium">
            <PaperclipIcon className="size-4" />
            Drop files to attach
          </div>
        </div>
      )}
      <div className="mx-auto flex size-full max-w-3xl min-h-0 flex-col px-4">
        <div data-sidebar-toggle className="flex shrink-0 py-2 md:hidden">
          <Button
            variant="ghost"
            size="sm"
            shape="square"
            icon={SidebarSimpleIcon}
            className="min-h-11 min-w-11"
            aria-label="Open threads"
            data-sidebar-toggle
            onClick={onOpenSidebar}
          />
        </div>

        <BetaChatUsage refreshKey={`${threadId}:${isBusy}`} />
        {agentId && !ownerConflict && externalLinksAllowed && (
          <div className="mx-10 mt-3 flex items-center justify-between rounded-xl border border-kumo-brand/25 bg-kumo-brand/5 px-3 py-2 text-sm">
            <span><span className="font-semibold">{agentName}</span><span className="ms-2 text-xs text-kumo-default">Direct Agent conversation</span></span>
            <a href={`/agents?agent=${encodeURIComponent(agentId)}`} className="text-xs font-medium text-kumo-default underline hover:no-underline">View Agent</a>
          </div>
        )}

        {roleId && roleName && !ownerConflict && (
          <div className="mx-10 mt-3 flex items-center justify-between rounded-xl border border-kumo-brand/25 bg-kumo-brand/5 px-3 py-2 text-sm">
            <span><span className="font-semibold">{roleName}</span><span className="ms-2 text-xs text-kumo-subtle">Bounded on-demand Role</span></span>
            <a href="/manage/agents" className="text-xs font-medium text-kumo-brand hover:underline">Role Catalog</a>
          </div>
        )}

        {showChatWorkContext({ ownerConflict, agentId, roleId, locked: workContextLocked, selection: workSelection }) && <ChatWorkContext
          selection={workSelection} locked={workContextLocked} busy={isBusy}
          onChange={next => {
            const selection = changeChatWork(workSelectionRef.current, next, workContextLockedRef.current);
            workSelectionRef.current = selection;
            setWorkSelection(selection);
            persistLive();
          }}
        />}
        <OwnerChatNotice state={capabilityNotice} onReview={onReviewSystem} />

        {ownerConflict && (
          <div role="status" className="mx-10 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-kumo-warning/30 bg-kumo-warning/5 px-4 py-3 text-sm">
            <div>
              <p className="font-medium">Saved on this device</p>
              <p className="text-kumo-subtle">This older conversation cannot sync or continue in the current workspace. Its local copy is preserved.</p>
            </div>
            <Button type="button" size="sm" variant="secondary" onClick={onNewThread}>New chat</Button>
          </div>
        )}

        <MessageScrollerProvider autoScroll>
          <MessageScroller className="flex-1">
            <MessageScrollerViewport className="[scrollbar-width:none]! [&::-webkit-scrollbar]:hidden">
              <MessageScrollerContent className="gap-5 py-6">
                {!hasMessages && (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                    <p className="text-xs font-semibold uppercase tracking-[.14em] text-kumo-strong">{activeLabel}</p>
                    <h2 className="text-lg font-semibold text-kumo-default">Hey {OWNER_NAME}</h2>
                    <p className="max-w-sm text-sm text-kumo-subtle">
                      {roleId && roleName
                        ? `Give ${roleName} one bounded assignment. This uses the primary Agent's runtime and does not create a persistent identity.`
                        : agentId
                        ? `${agentName} can use only the capabilities assigned on its Agent record.`
                        : capabilityNotice.kind === "ready"
                        ? "What would you like to accomplish?"
                        : "Bring me an idea, a question, or something you need done."}
                    </p>
                  </div>
                )}
                {messages.map((message, index) => (
                  // Key by position, not message.id: the id of an optimistic
                  // user message changes once the server echoes it, and a key
                  // change remounts the item (a visible flash with
                  // content-visibility: auto).
                  <MessageScrollerItem key={`${message.role}-${index}`} messageId={`${message.role}-${index}`}>
                    <ChatMessage
                      message={message}
                      readOnly={ownerConflict}
                      usage={
                        message.metadata?.turnId
                          ? usageByTurn.get(message.metadata.turnId)
                          : undefined
                      }
                      busy={isBusy}
                      isLastUser={message.id === lastUserId}
                      isLastAssistant={message.id === lastAssistantId}
                      onEdit={editMessage}
                      onRetry={retryMessage}
                      onRegenerate={regenerateLastReply}
                      onFork={forkFromMessage}
                      onRespond={respondToInput}
                    />
                  </MessageScrollerItem>
                ))}
                {!ownerConflict && <WorkThread key={threadId} threadId={threadId} onCreatedWork={work=>{
                  // The server confirms this exact Work was created in this
                  // owner's conversation. Never replace an existing selection.
                  if(workSelectionRef.current || roleId) return;
                  const selection={...work,intent:'observe' as const};
                  workSelectionRef.current=selection;setWorkSelection(selection);persistLive();
                }}/>}
                {!ownerConflict && <TaskRunCard threadId={threadId} />}
                {!ownerConflict && showThinking && (
                  <MessageScrollerItem messageId="thinking">
                    <Marker role="status">
                      <MarkerIcon>
                        <Loader size={14} />
                      </MarkerIcon>
                      <MarkerContent className="shimmer">Thinking...</MarkerContent>
                    </Marker>
                  </MessageScrollerItem>
                )}
                {!ownerConflict && !isBusy && (agent.error || failedTurn) && (
                  <MessageScrollerItem messageId="error">
                    <Bubble variant="destructive">
                      <BubbleContent role="alert">
                        <p className="font-medium">Sofie couldn&rsquo;t finish this turn.</p>
                        <p>{contextLimit ? "This conversation contains more context than Sofie can safely use. Start a new conversation with a shorter request. For existing Work, open it and choose Discuss with Sofie to keep its saved context." : accountingFence ? "Sofie can't start a paid turn while a Work or another paid operation is running, or while an earlier operation has an unresolved accounting condition. No further model call was made; any allowance already reserved for this turn stays charged. To stop a running Work, open it and choose Stop Work. Try again after the Work finishes, and review Work and system status if this persists." : "Review the selected model and system status, then retry or send a new message."}</p>
                        {contextLimit ? <Button className="mt-3" size="sm" variant="secondary" onClick={onNewThread}>New conversation</Button> : <><Button
                          className="mt-3 me-2"
                          size="sm"
                          variant="secondary"
                          disabled={isBusy || !lastUserId}
                          icon={ArrowClockwiseIcon}
                          onClick={regenerateLastReply}
                        >
                          Retry request
                        </Button>
                        <Button
                          className="mt-3"
                          size="sm"
                          variant="secondary"
                          onClick={onReviewSystem}
                        >
                          Review setup
                        </Button>
                        </>}
                      </BubbleContent>
                    </Bubble>
                  </MessageScrollerItem>
                )}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton />
          </MessageScroller>
        </MessageScrollerProvider>

        {!ownerConflict && reattachNote && (
          <div role="status" className="mx-4 mb-2 rounded-lg border border-kumo-warning/30 bg-kumo-warning/5 px-3 py-2 text-sm text-kumo-warning">
            Reconnect was incomplete — this reply may be partial. Send a new message to continue.
            <button className="ms-2 text-xs underline" onClick={clearReattachNote}>Dismiss</button>
          </div>
        )}
        {!ownerConflict && (
          <footer className="relative pb-4 pt-2">
          {stopError && (
            <p role="alert" className="mb-2 rounded-lg bg-kumo-danger/10 px-3 py-2 text-sm text-kumo-danger">
              {stopError}
              <button className="ms-2 text-xs underline" onClick={() => setStopError(null)}>Dismiss</button>
            </p>
          )}
          {paletteOpen && (
            <div
              role="listbox"
              aria-label="Commands"
              className="absolute inset-x-0 bottom-full z-20 mb-1 overflow-hidden rounded-lg bg-kumo-base shadow-lg ring ring-kumo-line"
            >
              <p className="px-3 pt-2 pb-1 text-[11px] font-medium text-kumo-subtle">
                Commands
              </p>
              <div className="max-h-64 overflow-y-auto pb-1">
                {paletteCommands.map((command, commandIndex) => (
                  <button
                    key={command.name}
                    type="button"
                    role="option"
                    aria-selected={commandIndex === activePaletteIndex}
                    className={cn(
                      "flex w-full items-baseline gap-2 px-3 py-2 text-start text-sm",
                      commandIndex === activePaletteIndex && "bg-kumo-tint text-kumo-strong",
                    )}
                    // Keep the textarea focused; the click still fires.
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setPaletteIndex(commandIndex)}
                    onClick={() => applyCommand(command)}
                  >
                    <span className="shrink-0 font-mono text-xs font-medium">/{command.name}</span>
                    <span className="truncate text-xs text-kumo-subtle">
                      {command.description}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <form
            className="rounded-xl bg-kumo-base p-2 ring ring-kumo-hairline focus-within:ring-kumo-focus/40"
            onSubmit={(event) => {
              event.preventDefault();
              void sendDraft();
            }}
          >
            {uploadError && <p role="alert" className="px-2 py-1 text-sm text-kumo-danger">{uploadError}</p>}
            {!composerReady && <p role="status">Preparing your conversation…</p>}
            {savingConversation && <p role="status" className="px-2 py-1 text-sm">Saving conversation…</p>}
            {uploading && <p role="status" className="px-2 py-1 text-sm">Uploading attachments…</p>}
            {attachments.length > 0 && (
              <AttachmentGroup className="px-1 pb-2">
                {attachments.map((attachment) => (
                  <Attachment key={attachment.id} size="sm">
                    <AttachmentMedia
                      variant={attachment.mediaType.startsWith("image/") ? "image" : "icon"}
                    >
                      {attachment.mediaType.startsWith("image/") ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={attachment.dataUrl} alt={attachment.name} />
                      ) : (
                        <FileIcon />
                      )}
                    </AttachmentMedia>
                    <AttachmentContent>
                      <AttachmentTitle>{attachment.name}</AttachmentTitle>
                      <AttachmentDescription>
                        {formatBytes(attachment.size)}
                      </AttachmentDescription>
                    </AttachmentContent>
                    {!uploading && <AttachmentActions>
                      <AttachmentAction
                        aria-label={`Remove ${attachment.name}`}
                        icon={XIcon}
                        onClick={() => removeAttachment(attachment.id)}
                      />
                    </AttachmentActions>}
                  </Attachment>
                ))}
              </AttachmentGroup>
            )}
            <InputArea
              ref={composerRef}
              disabled={!composerReady || uploading || savingConversation}
              value={draft}
              aria-label={`Message ${activeLabel}`}
              placeholder={`Message ${activeLabel}... (/ for commands)`}
              data-thread-composer={threadId}
              onFocus={event => onComposerFocus(event.currentTarget)}
              onSelect={event => onComposerFocus(event.currentTarget)}
              onBlur={() => onComposerFocus(null)}
              autoResize
              minRows={1}
              maxRows={7}
              className="w-full rounded-none bg-transparent px-1 text-sm ring-0 focus:ring-0"
              onChange={(event) => {
                onComposerFocus(event.currentTarget);
                setDraft(event.target.value);
                setPaletteDismissed(false);
              }}
              onPaste={(event) => {
                if (event.clipboardData.files.length === 0) return;
                event.preventDefault();
                void addFiles(event.clipboardData.files);
              }}
              onKeyDown={(event) => {
                if (paletteOpen) {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setPaletteIndex((activePaletteIndex + 1) % paletteCommands.length);
                    return;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setPaletteIndex(
                      (activePaletteIndex - 1 + paletteCommands.length) %
                        paletteCommands.length,
                    );
                    return;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    applyCommand(paletteCommands[activePaletteIndex]);
                    return;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setPaletteDismissed(true);
                    return;
                  }
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void sendDraft();
                }
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) void addFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <div className="mt-1 flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                shape="square"
                icon={PlusIcon}
                disabled={uploading || savingConversation}
                aria-label="Attach files"
                title="Attach files"
                className="text-kumo-subtle"
                onClick={() => fileInputRef.current?.click()}
              />
              <div className="ms-auto flex items-center gap-1">
                <QualifiedModelControls model={model} models={models} onModelChange={onModelChange} reasoning={reasoning} onReasoningChange={onReasoningChange} />
                {speechSupported && (
                  <Button
                    type="button"
                    variant="ghost"
                    shape="circle"
                    icon={
                      listening ? <MicrophoneIcon weight="fill" /> : <MicrophoneIcon />
                    }
                    aria-label={listening ? "Stop voice input" : "Start voice input"}
                    title={listening ? "Stop voice input" : "Start voice input"}
                    className={cn(
                      "text-kumo-subtle",
                      listening && "animate-pulse !text-kumo-danger",
                    )}
                    onClick={toggleVoice}
                  />
                )}
                {isBusy ? (
                  <Button
                    type="button"
                    variant="secondary"
                    shape="circle"
                    icon={<StopIcon weight="fill" />}
                    aria-label="Stop"
                    onClick={() => void stopTurn()}
                  />
                ) : (
                  <Button
                    type="submit"
                    variant="primary"
                    shape="circle"
                    icon={ArrowUpIcon}
                    aria-label="Send"
                    disabled={!composerReady || uploading || savingConversation || (draft.trim().length === 0 && attachments.length === 0)}
                  />
                )}
              </div>
            </div>
          </form>
          <p className="h-6 pt-2 text-center text-[11px] text-kumo-subtle">
            {threadUsage.inputTokens > 0 ? `${formatUsage(threadUsage)} this thread` : "\u00A0"}
          </p>
          </footer>
        )}
      </div>
    </main>
  );
}

/**
 * Provider mark rendered from the models.dev logo set. The SVGs are drawn
 * with `fill="currentColor"`, which an <img> would rasterize as black, so
 * the logo is applied as a CSS mask over the button's text color instead.
 * A hidden <img> probes availability; unknown providers fall back to their
 * two-letter initials.
 */
function ProviderLogo({ provider }: { provider: string }) {
  const [failed, setFailed] = useState(false);
  const src = `https://models.dev/logos/${encodeURIComponent(provider)}.svg`;
  if (failed) return <>{provider.slice(0, 2)}</>;
  return (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt="" hidden onError={() => setFailed(true)} />
      <span
        aria-hidden
        className="size-4 bg-current [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]"
        style={{ maskImage: `url(${src})` }}
      />
    </>
  );
}

function ReasoningPicker({
  reasoning,
  onSelect,
}: {
  reasoning: ReasoningId;
  onSelect: (id: ReasoningId) => void;
}) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close when clicking anywhere outside the picker.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  const selected = REASONING_OPTIONS.find((option) => option.id === reasoning);

  return (
    <div ref={containerRef} className="relative">
      <Button
        type="button"
        variant="ghost"
        aria-label="Select reasoning effort"
        aria-expanded={open}
        title="Reasoning effort"
        className="text-kumo-subtle hover:text-kumo-default"
        onClick={() => setOpen((prev) => !prev)}
      >
        <BrainIcon className="size-4 shrink-0" weight={reasoning === "default" ? "regular" : "fill"} />
        {reasoning !== "default" && <span className="truncate">{selected?.name}</span>}
        <CaretDownIcon className="size-3 shrink-0" />
      </Button>
      {open && (
        <div className="absolute bottom-full end-0 z-30 mb-2 flex w-60 max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl bg-kumo-base shadow-lg ring ring-kumo-line">
          <div role="listbox" aria-label="Reasoning effort" className="p-1.5">
            {REASONING_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="option"
                aria-selected={option.id === reasoning}
                className="w-full rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-kumo-tint"
                onClick={() => {
                  onSelect(option.id);
                  setOpen(false);
                }}
              >
                <span className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-medium">{option.name}</span>
                  {option.id === reasoning && <CheckIcon className="size-3.5 shrink-0" />}
                </span>
                <span className="block truncate text-xs text-kumo-subtle">{option.description}</span>
              </button>
            ))}
          </div>
          <p className="border-t border-kumo-hairline px-3 py-2 text-[11px] text-kumo-subtle">
            Applies to the next message. Levels vary by model.
          </p>
        </div>
      )}
    </div>
  );
}

function OwnerChatNotice(props: { state: CapabilityNoticeState; onReview: () => void }) {
  const allowed = useDestinationAllowed();
  if (!allowed("/manage")) return props.state.kind === "unavailable" ? <p role="status" className="px-5 py-3 text-sm text-kumo-subtle">Service status could not be checked. Your saved conversations remain available.</p> : null;
  return <CapabilityNotice {...props} />;
}

function QualifiedModelControls(props: { model: string; models: ModelOption[]; onModelChange: (id: string) => void; reasoning: ReasoningId; onReasoningChange: (value: ReasoningId) => void }) {
  const allowed = useDestinationAllowed();
  if (!allowed("/manage")) return null;
  return <><ReasoningPicker reasoning={props.reasoning} onSelect={props.onReasoningChange} /><ModelPicker model={props.model} models={props.models} onSelect={props.onModelChange} /></>;
}

function ModelPicker({
  model,
  models,
  onSelect,
}: {
  model: string;
  models: ModelOption[];
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // null shows every provider; "favorites" narrows to starred models.
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<string[]>(loadModelFavorites);
  const containerRef = useRef<HTMLDivElement>(null);

  // Close when clicking anywhere outside the picker.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open]);

  function toggleFavorite(id: string) {
    setFavorites((prev) => {
      const next = prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id];
      try {
        ownerLocalStorage.setItem(MODEL_FAVORITES_KEY, JSON.stringify(next));
      } catch {
        // Storage unavailable; favorites still apply for this session.
      }
      return next;
    });
  }

  const providers = [...new Set(models.map((option) => modelProvider(option.id)))].sort();
  const needle = query.trim().toLowerCase();
  const filtered = models.filter((option) => {
    if (providerFilter === "favorites" && !favorites.includes(option.id)) return false;
    if (
      providerFilter !== null &&
      providerFilter !== "favorites" &&
      modelProvider(option.id) !== providerFilter
    )
      return false;
    return (
      needle.length === 0 ||
      option.id.toLowerCase().includes(needle) ||
      option.name.toLowerCase().includes(needle)
    );
  });
  const label = models.find((option) => option.id === model)?.name ?? model.split("/").pop() ?? model;

  return (
    <div ref={containerRef} className="relative">
      <Button
        type="button"
        variant="ghost"
        aria-label="Select model"
        aria-expanded={open}
        className="max-w-40 text-kumo-subtle hover:text-kumo-default"
        onClick={() => {
          setOpen((prev) => !prev);
          setQuery("");
        }}
      >
        <span className="truncate">{label}</span>
        <CaretDownIcon className="size-3 shrink-0" />
      </Button>
      {open && (
        <div className="absolute bottom-full end-0 z-30 mb-2 flex w-[26rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl bg-kumo-base shadow-lg ring ring-kumo-line">
          <div className="flex items-center gap-2 border-b border-kumo-hairline px-3 py-2">
            <MagnifyingGlassIcon className="size-4 shrink-0 text-kumo-subtle" />
            <input
              autoFocus
              value={query}
              placeholder="Search models..."
              aria-label="Search models"
              className="w-full bg-transparent text-sm outline-none placeholder:text-kumo-placeholder"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setOpen(false);
              }}
            />
          </div>
          <div className="flex min-h-0">
            <div
              role="tablist"
              aria-label="Filter by provider"
              className="flex max-h-80 w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-e border-kumo-hairline p-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              <button
                type="button"
                role="tab"
                aria-selected={providerFilter === "favorites"}
                aria-label="Favorites"
                title="Favorites"
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-lg text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default",
                  providerFilter === "favorites" && "bg-kumo-tint text-kumo-strong",
                )}
                onClick={() =>
                  setProviderFilter((prev) => (prev === "favorites" ? null : "favorites"))
                }
              >
                <StarIcon className="size-4" />
              </button>
              {providers.map((provider) => (
                <button
                  key={provider}
                  type="button"
                  role="tab"
                  aria-selected={providerFilter === provider}
                  aria-label={provider}
                  title={provider}
                  className={cn(
                    "flex size-8 shrink-0 items-center justify-center rounded-lg text-xs font-semibold uppercase text-kumo-subtle transition-colors hover:bg-kumo-tint hover:text-kumo-default",
                    providerFilter === provider && "bg-kumo-tint text-kumo-strong",
                  )}
                  onClick={() =>
                    setProviderFilter((prev) => (prev === provider ? null : provider))
                  }
                >
                  <ProviderLogo provider={provider} />
                </button>
              ))}
            </div>
            <div
              role="listbox"
              aria-label="Models"
              className="max-h-80 min-w-0 flex-1 overflow-y-auto p-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {filtered.length === 0 && (
                <p className="px-2 py-2 text-xs text-kumo-subtle">
                  {models.length === 0
                    ? "Model list unavailable."
                    : providerFilter === "favorites" && favorites.length === 0
                      ? "No favorites yet. Star a model to pin it here."
                      : "No models match."}
                </p>
              )}
              {filtered.map((option) => {
                const tier = priceTier(option.pricing);
                const starred = favorites.includes(option.id);
                return (
                  <div
                    key={option.id}
                    className="group/model relative rounded-lg transition-colors hover:bg-kumo-tint"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={option.id === model}
                      className="w-full px-2 py-1.5 pe-14 text-start"
                      onClick={() => {
                        onSelect(option.id);
                        setOpen(false);
                      }}
                    >
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-sm font-medium">{option.name}</span>
                        {tier && (
                          <span className="shrink-0 text-[11px] text-kumo-subtle">{tier}</span>
                        )}
                        {option.id === model && <CheckIcon className="size-3.5 shrink-0" />}
                      </span>
                      <span className="block truncate text-xs text-kumo-subtle">
                        {option.description || option.id}
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={starred ? `Unfavorite ${option.name}` : `Favorite ${option.name}`}
                      aria-pressed={starred}
                      className={cn(
                        "absolute end-2 top-1/2 -translate-y-1/2 rounded p-1 transition-opacity",
                        starred
                          ? "text-yellow-500 hover:text-yellow-500"
                          : "text-kumo-inactive hover:text-kumo-default",
                      )}
                      onClick={() => toggleFavorite(option.id)}
                    >
                      <StarIcon className="size-4" weight={starred ? "fill" : "regular"} />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ChatMessage({
  message,
  readOnly,
  usage,
  busy,
  isLastUser,
  isLastAssistant,
  onEdit,
  onRetry,
  onRegenerate,
  onFork,
  onRespond,
}: {
  message: EveMessage;
  readOnly: boolean;
  usage?: TurnUsage;
  busy: boolean;
  isLastUser: boolean;
  isLastAssistant: boolean;
  onEdit: (text: string) => void;
  onRetry: (text: string) => void;
  onRegenerate: () => void;
  onFork: (message: EveMessage, includeTurn: boolean, draft?: string) => void;
  onRespond: (requestId: string, optionId: string) => void;
}) {
  const align = message.role === "user" ? "end" : "start";
  const text = messageText(message);
  const assistantDone =
    message.role === "assistant" && message.metadata?.status !== "streaming";
  const actionRowClass =
    "flex items-center gap-1 opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100";
  return (
    <Message align={align}>
      <MessageContent className="gap-2">
        {message.parts.map((part, index) => (
          <ChatPart key={index} part={part} role={message.role} readOnly={readOnly} onRespond={onRespond} onEnterpriseRefresh={!busy && !readOnly ? onRetry : undefined} />
        ))}
        {message.role === "assistant" && text.length > 0 && (
          <div className={cn(actionRowClass, !assistantDone && "invisible")}>
            <CopyButton text={text} />
            {isLastAssistant && !busy && !readOnly && (
              <Button
                variant="ghost"
                size="xs"
                shape="square"
                icon={ArrowClockwiseIcon}
                aria-label="Send again"
                title="Send again — re-asks the last message as a new turn with the currently selected model"
                className="text-kumo-subtle"
                onClick={onRegenerate}
              />
            )}
            {!busy && !readOnly && (
              <Button
                variant="ghost"
                size="xs"
                shape="square"
                icon={GitBranchIcon}
                aria-label="Fork thread from here"
                title="Fork thread from here"
                className="text-kumo-subtle"
                onClick={() => onFork(message, true)}
              />
            )}
            {usage && (
              <span className="text-[11px] text-kumo-subtle">{formatUsage(usage)}</span>
            )}
          </div>
        )}
        {message.role === "user" && text.length > 0 && (
          <div className={cn(actionRowClass, "justify-end", busy && "invisible")}>
            <CopyButton text={text} />
            {!readOnly && (
              <Button
                variant="ghost"
                size="xs"
                shape="square"
                icon={PencilSimpleIcon}
                aria-label="Edit and resend"
                title={
                  isLastUser
                    ? "Edit and resend"
                    : "Edit and resend from here (forks into a new thread)"
                }
                className="text-kumo-subtle"
                onClick={() => {
                  // Editing the last message just refills the composer; editing
                  // an earlier one forks, since sessions are append-only and the
                  // messages after it shouldn't come along.
                  if (isLastUser) onEdit(text);
                  else onFork(message, false, text);
                }}
              />
            )}
            {isLastUser && !readOnly && (
              <Button
                variant="ghost"
                size="xs"
                shape="square"
                icon={ArrowClockwiseIcon}
                aria-label="Retry"
                className="text-kumo-subtle"
                onClick={() => onRetry(text)}
              />
            )}
          </div>
        )}
      </MessageContent>
    </Message>
  );
}

function ChatPart({
  onEnterpriseRefresh,
  part,
  role,
  readOnly,
  onRespond,
}: {
  onEnterpriseRefresh?: (message: string) => void;
  part: EveMessagePart;
  role: "assistant" | "user";
  readOnly: boolean;
  onRespond: (requestId: string, optionId: string) => void;
}) {
  switch (part.type) {
    case "text": {
      if (part.text.length === 0) return null;
      if (role === "user") {
        return (
          <Bubble align="end">
            <BubbleContent className="whitespace-pre-wrap">{part.text}</BubbleContent>
          </Bubble>
        );
      }
      return (
        <Bubble variant="ghost">
          <BubbleContent>
            <Markdown>{part.text}</Markdown>
          </BubbleContent>
        </Bubble>
      );
    }

    case "reasoning":
      if (part.text.trim().length === 0) return null;
      return (
        <details className="group/reasoning">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 text-xs text-kumo-subtle hover:text-kumo-default [&::-webkit-details-marker]:hidden">
            <SparkleIcon className="size-3" aria-hidden />
            Reasoning
          </summary>
          <p className="mt-2 whitespace-pre-wrap border-s-2 border-kumo-hairline ps-3 text-xs text-kumo-subtle">
            {part.text}
          </p>
        </details>
      );

    case "file":
      return (
        <Attachment size="sm" className="w-fit max-w-full">
          <AttachmentMedia>
            <FileIcon />
          </AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle>{part.filename ?? "Attachment"}</AttachmentTitle>
            <AttachmentDescription>{part.mediaType}</AttachmentDescription>
          </AttachmentContent>
          {part.url && (
            <AttachmentTrigger
              render={
                <a
                  href={part.url}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Open ${part.filename ?? "attachment"}`}
                />
              }
            />
          )}
        </Attachment>
      );

    case "tool": {
      const request = part.interaction?.status === "open" ? part.interaction.request : undefined;
      const presentationState = part.state === "completed" ? "output-available" : part.state === "failed" || part.state === "rejected" ? "output-error" : part.state === "approval" ? "approval-requested" : part.state === "streaming" ? "input-streaming" : "input-available";
      const {label,failed,governed} = toolPresentation(part.name,part.input,"output" in part?part.output:undefined,presentationState);
      const running = presentationState === "input-streaming" || presentationState === "input-available";
      const expandable = part.input !== undefined || presentationState === "output-available" || presentationState === "output-error";

      const marker = (
        <Marker role={running ? "status" : undefined}>
          <MarkerIcon>
            {running ? (
              <Loader size={14} />
            ) : failed ? (
              <XIcon />
            ) : presentationState === "output-available" ? (
              <CheckIcon />
            ) : (
              <WrenchIcon />
            )}
          </MarkerIcon>
          <MarkerContent className={running ? "shimmer" : undefined}>{label}</MarkerContent>
        </Marker>
      );

      return (
        <div className="flex flex-col gap-2">
          {part.name === "mission_control" && presentationState === "output-available" && <EnterpriseMissionCard input={part.input} output={part.output} onRefresh={onEnterpriseRefresh} />}
          {expandable ? (
            <details>
              <summary aria-label={`${label}. Open Proof of Work / Advanced`} className="w-fit cursor-pointer list-none rounded-md hover:brightness-125 [&::-webkit-details-marker]:hidden">
                {marker}
                {governed && <span className="ms-5 text-xs text-kumo-subtle">Proof of Work / Advanced</span>}
              </summary>
              <div className="mt-2 flex flex-col gap-2 border-s-2 border-kumo-hairline ps-3">
                {governed && <p className="text-xs text-kumo-subtle">Technical evidence: {part.name}</p>}
                <ToolPayload label="Input" value={part.input} />
                {presentationState === "output-error" && <ToolPayload label="Error" value={part.error?.message ?? "The tool did not complete."} />}
                {presentationState === "output-available" && (
                  <ToolPayload label="Output" value={part.output} />
                )}
              </div>
            </details>
          ) : (
            marker
          )}
          {presentationState === "output-error" && (
            <Bubble variant="destructive">
              <BubbleContent>{governed ? "This action needs attention. Open Proof of Work / Advanced for the details." : part.error?.message ?? "The tool did not complete."}</BubbleContent>
            </Bubble>
          )}
          {request && (
            <Bubble variant="outline">
              <BubbleContent>
                <div className="flex flex-col gap-3">
                  <p>{request.prompt}</p>
                  <div className="flex flex-wrap gap-2">
                    {(request.options ?? []).map((option) => (
                      <Button
                        key={option.id}
                        size="sm"
                        variant={
                          option.style === "danger"
                            ? "destructive"
                            : option.style === "primary"
                              ? "primary"
                              : "secondary"
                        }
                        disabled={readOnly}
                        onClick={() => onRespond(part.interaction!.interactionId, option.id)}
                      >
                        {option.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </BubbleContent>
            </Bubble>
          )}
        </div>
      );
    }

    case "interaction": {
      const signIn = part.request.signIn;
      return (
        <Bubble variant="outline">
          <BubbleContent>
            <p>{signIn?.displayName ?? part.request.title ?? part.request.prompt}</p>
            {part.status === "settled" ? (
              <p>{part.outcome === "accepted" ? "Completed" : "Closed"}</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {signIn?.userCode && <code>{signIn.userCode}</code>}
                {!readOnly && signIn?.url && <LinkButton href={signIn.url} external>Sign in</LinkButton>}
                {part.request.options?.map(option => (
                  <Button key={option.id} size="sm" disabled={readOnly}
                    onClick={() => onRespond(part.interactionId, option.id)}>{option.label}</Button>
                ))}
              </div>
            )}
          </BubbleContent>
        </Bubble>
      );
    }

    default:
      return null;
  }
}
