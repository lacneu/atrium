import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  AttachmentPrimitive,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAttachment,
  useComposer,
  useComposerRuntime,
  useMessage,
  useThread,
} from "@assistant-ui/react";
import { WidgetPart } from "./widgets/WidgetPart";
import { YouTubeVideoPart } from "./widgets/YouTubeVideoPart";
import { copyTextOfContent, type CopyablePart } from "./widgets/youtubeVideo";
import {
  createContext,
  type CSSProperties,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  useAction, useQuery, useMutation, useConvex } from "convex/react";
import { useNavigate } from "@tanstack/react-router";
import { pathOf } from "../../convex/lib/folderTree";
import { api } from "./convexApi";
import { exportTextOf } from "./convertMessage";
import type { Id } from "./convexApi";
import { APP_HOST } from "@/lib/appHost";
import {
  isMac,
  matchesShortcut,
  shortcutLabel,
  type Shortcut,
} from "@/lib/shortcuts";
import { useResolvedMode } from "@/lib/useChart";
import { uploadProgressStore } from "./uploadProgressStore";
import { attachmentAddInFlight } from "./attachmentBusy";
import { TalkControl, type TalkPresence } from "./TalkControl";
import { pickAvatarLogo, avatarLogoMode, brandInitials } from "@/lib/brandLogo";
import {
  QUOTE_EXCERPT_CLIENT_MAX,
  addPendingQuote,
  clearPendingQuotes,
  pendingQuoteKey,
  removePendingQuote,
  usePendingQuotes,
  type PendingQuote,
} from "./pendingQuote";
import { previewFromText } from "./bookmarkView";
import { AtriumMark } from "@/components/AtriumMark";
import {
  AssistantIdentityContext,
  useAssistantIdentity,
  assistantDisplayName,
  type AssistantIdentity,
} from "./assistantIdentity";
import {
  filterAgents,
  type PickableAgent,
} from "./AgentPicker";
import {
  agentRefEquals,
  findAgentDisplay,
  homonymAgentKeys,
  mayRemoveRoomAgent,
  orderComposerAgents,
  resolveAgentSelectorGate,
  withRoomRoster,
  type AgentRef,
  type AgentSelectorGate,
} from "./perTurnAgent";
import { addableOutsideList, joinSectionOpen } from "./roomSections";
import {
  arrivalRoleFor,
  invitableRoles,
  managesRoom,
  mayRemoveMember,
  type MemberRole,
} from "./conversationRoles";
import type { ConvexId, ConvexMessageView } from "./convexTypes";
import {
  transcriptToMarkdown,
  transcriptToJson,
  exportFilename,
  windowIsTruncated,
  type ExportMessage,
} from "./transcriptExport";
import {
  ArrowUp,
  AtSign,
  Bookmark as BookmarkIcon,
  Bot,
  Users,
  CornerDownRight,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock,
  Crown,
  Code,
  Download,
  Ellipsis,
  Eye,
  GitBranch,
  Image as ImageIcon,
  LoaderCircle,
  Lock,
  Maximize2,
  Mic,
  Minimize2,
  Paperclip,
  Pin,
  PinOff,
  User,
  UserPlus,
  Plus,
  Reply,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Timer,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import type { HandOffFacts } from "./handOffFacts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  ActionBarMore,
  ActionBarMoreContent,
  ActionBarMoreItem,
  ActionBarMoreSeparator,
  ActionBarMoreTrigger,
} from "@/components/ui/action-bar-more";
import { formatDateTime, formatDurationShort } from "@/lib/format";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useConfirm, usePrompt } from "@/components/ConfirmDialog";
import { flashSidebarChat } from "./sidebarFlash";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";
import { CronActivity, CronDetailContext, type CronDetailApi } from "./CronActivity";
import { PlanActivity } from "./PlanActivity";
import { CronDetailContent } from "./CronDetailPanel";
import type { CronPartView } from "./convexTypes";
import {
  ConversationPanel,
  roleTitle,
  RoomPresence,
  type ConversationIntent,
  type ConversationTab,
} from "./ConversationPanel";
import { mentionTokenFor } from "./MentionPicker";
import { nameAgentInComposer, nameInComposer } from "./pendingMention";
import { GatewayMark } from "./GatewayMark";
import { Avatar } from "./ChatParticipants";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { PanelBodyBoundary } from "./PanelBodyBoundary";
import { useWorkspaceRoom } from "./useWorkspaceRoom";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";
import {
  resolveSpeechLang,
  speakText,
  stopSpeaking,
  playGatewayAudio,
  stopGatewayAudio,
  startDictation,
  DICTATION_ENGINE_GAVE_UP,
  stripMarkdownForSpeech,
  ttsSupported,
  dictationSupported,
  type ChatVoiceConfig,
  type DictationHandle,
} from "./speech";
import { createPortal } from "react-dom";
import {
  appendDictated,
  canSendWhileDictating,
  appendHeldDictation,
  currentEngineGen,
  getHeldDictation,
  holdDictation,
  markHeldEngineEnded,
  releaseHeldDictation,
  releaseHeldDictationById,
  releaseHeldKeepingWords,
  clearHeldPendingSend,
  clearHeldPendingRestore,
  endHeldSendingById,
  reattachHeldEngine,
  requestHeldRestore,
  setHeldInterim,
  subscribeHeldDictation,
} from "./dictationHold";
import {
  useConvexChatRuntime,
  type TurnGate,
  type ChatRouting,
} from "./useConvexChatRuntime";
import { uiPrefOptimisticUpdate } from "./uiPrefOptimistic";
import { deleteMessageOptimisticUpdate } from "./deleteMessageOptimistic";
import { writeTargetId } from "./displayGroups";
import { RunStatus } from "./RunStatus";
import { TurnClock } from "./TurnClock";
import { TurnActivityAnchorContext, threadStreaming } from "./turnActivityAnchor";
import { lastUserTurnAt, useDeliveringSignal } from "./useDeliveringSignal";
import {
  turnBaselineMs,
  turnElapsedMs,
  turnClockLabel,
} from "./turnClockView";
import { InlineTurnActivity } from "./InlineTurnActivity";
import { CommentaryNote, ThinkingBlock } from "./ReasoningBlocks";
import { QueuedDock } from "./QueuedDock";
import { QueueDockContext, type QueueDockValue, type QueuedTurnView } from "./queueDockContext";
import { stopReserveFollow } from "./queueReserve";
import { QueuedTurnContext } from "./queuedTurnContext";
import {
  CustodyBadge,
  FollowUpSendControl,
  useFollowUpState,
} from "./FollowUpSendControl";
import {
  alternateFollowUp,
  custodyBadge,
  primaryFollowUp,
  type FollowUpSendMode,
} from "./followUpComposer";
import { GatewayDegradedContext } from "./gatewayDegradedContext";
import {
  BookmarkGutter,
  BookmarkNavRail,
  BookmarksProvider,
  BookmarkToggleButton,
  focusAnchor,
  useBookmarks,
} from "./Bookmarks";
import { ToolActivity } from "./ToolActivity";
import { MessageSubAgents } from "./SubAgentActivity";
import { CompactionNotice } from "./CompactionNotice";
import { ModelFallbackNotice } from "./ModelFallbackNotice";
import { GatewayNotices } from "./GatewayNotices";
import { TurnInterruptionNotice } from "./TurnInterruptionNotice";
import { turnInterrupted, type TurnInterruption } from "./turnInterruptionView";
import { usageBadgeView, type ProviderUsageView } from "./usageView";
import {
  assistantEmptyState,
  delegatedRepliesFor,
  extractSpawnedChildKeys,
  type DelegatedSlot,
} from "./assistantEmptyState";
import { errorDetailView, messageHasText } from "./runStatusView";
import { steerSegmentSilent } from "./steerSegmentView";
import { LightboxProvider } from "./ImageLightbox";
import { isPastedFile, markPastedFile, routePaste } from "./pasteRouting";
import { parseChatReferenceCandidate } from "./chatReference";
import { PromptBridgeContext, sharedPromptBridge } from "./promptBridge";
import { takePendingFocusTerms } from "./pendingFocusTerms";
import { chatBannerKind } from "./chatBanner";
import { useInstanceCapabilities } from "./useInstanceCapabilities";
import type { ToolActivityPart } from "./toolActivityView";
import {
  hasRunningSubAgent,
  subAgentRowsForMessage,
  type SubAgentRow,
} from "./subAgentActivityView";
import {
  composerQueueState,
  type ComposerQueueReason,
} from "./composerQueueState";
import {
  SourcesActivity,
  SourcesPanelContent,
  SourcesPanelContext,
  type SourcesPanelApi,
} from "./SourcesActivity";
import {
  SubAgentPanelContent,
  SubAgentPanelContext,
  type SubAgentPanelApi,
} from "./SubAgentPanel";
import { useResizableWidth, useIsMobile } from "@/lib/useSidebarLayout";
import { useFitLevel } from "@/lib/useFitLevel";
import { measureCloneWidths } from "@/lib/measureClone";
import { useCoarsePointer, useTouchReveal } from "@/lib/useMediaQuery";
import { composerAutoFocus, messageActionsReveal } from "./touchReveal";
import { BlockPicker } from "./BlockPicker";
import { blockKey, listSources, type GroupMember } from "./quoteBlocks";
import { bookmarkRefusalText, quoteRefusalText } from "./blockRefusals";
import { headerFitInput } from "./chatHeaderFit";
import {
  composerFitLevels,
  fitAttributes,
  levelAt,
  movableControls,
} from "./composerFit";
import { composerAround } from "./composerFocus";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { MediaPart } from "./MediaPart";
import { MarkdownText, AgentMarkdown } from "./MarkdownText";
import { FeedbackButton } from "./FeedbackDialog";
import { SessionKnobsGroup } from "./KnobRow";
import { SessionPanel } from "./SessionPanel";
import {
  getPinnedPanel,
  panelFitsBeside,
  panelIdentity,
  panelOpenHere,
  openPanel,
  releasePinnedPanel,
  setPinnedParams,
  subscribePinnedPanel,
  type PinnedPanelKind,
} from "./pinnedPanel";
import { useThreadLanding } from "./useThreadLanding";
import {
  DocumentViewerContent,
  DocumentViewerContext,
  type DocumentViewerApi,
  type ViewerDoc,
} from "./DocumentViewer";
import {
  capitalize,
  formatTokens,
  isOverridden,
  type SessionMetaView,
  type SessionSettingsView,
  effectiveContextUsed,
  contextPercentDivergence,
  contextSource,
  effectiveContextWindow,
} from "./sessionKnobs";
import { visibilityChipView } from "./sessionAccessView";
import { PermissionModePicker, PermissionModeSection } from "./PermissionModePicker";
import { ComposerAddMenu } from "./ComposerAddMenu";
import { ComposerMoreMenu } from "./ComposerMoreMenu";
import { TornMessageBoundary } from "./TornMessageBoundary";
import {
  inlineFinal,
  inlineHypothesisShown,
  retirePreviousForStart,
  sessionOwnsWords,
  takeComposerForSend,
  type InlineHost,
  type InlineSession,
} from "./inlineDictation";
import { isAgentPurgePending } from "./admin/groupManageView";
import {
  AgentRequestDock,
  AgentRequestsHeaderButton,
  AgentRequestsProvider,
  MessageAgentRequests,
  useAgentRequests,
} from "./AgentRequests";

// Top-level chat surface. Wires the reactive Convex-backed runtime into
// assistant-ui and renders the thread with custom renderers for run status,
// tool cards, and media (audio for TTS). No HTTP chat transport is used.

export interface ConvexChatProps {
  chatId: ConvexId<"chats"> | null;
  // Optional message to scroll to + highlight on open (deep-link `?m=`).
  focusMessageId?: string | null;
}

// Effective per-user UI toggles, resolved by getMe.ui (see convex/lib/uiPrefs).
// Provided via context so the deep action-bar buttons render conditionally
// without prop-drilling through assistant-ui's message primitives.
export type UiEffective = {
  showSource: boolean;
  showReport: boolean;
  copyAssistant: boolean;
  copyUser: boolean;
  showDelete: boolean;
  showTools: boolean;
  voiceInput: boolean;
  showUsage: boolean;
  autoReadAloud: boolean;
};
const DEFAULT_UI: UiEffective = {
  showSource: true,
  showReport: true,
  copyAssistant: true,
  copyUser: true,
  showDelete: true,
  showTools: false, // clean/content-focused view by default (see UI_PREF_CODE_DEFAULTS)
  voiceInput: false,
  showUsage: true, // subscription-quota transparency (admin can disable fleet-wide)
  autoReadAloud: true, // instance-level auto-read applies unless the user vetoes
};
// Per-instance voice settings (read-aloud) resolved for the OPEN chat — see
// convex/voice.voiceConfigForChat. Disabled defaults until the query lands.
const VoiceConfigContext = createContext<ChatVoiceConfig & { loaded: boolean }>({
  enabled: false,
  lang: "auto",
  rate: 1,
  autoRead: false,
  engine: "browser",
  loaded: false,
});

// Chat-wide read-aloud state: WHICH message is being read (and whether the
// gateway synthesis is still loading). One reading at a time — starting a new
// one stops the previous EVERYWHERE (audio + every button's visual state, the
// per-button local state left stale "speaking" buttons behind). The floating
// stop banner reads the same state, so stopping never depends on a hover-
// hidden action row.
type ReadAloudState = {
  active: { messageId: string; phase: "loading" | "playing" } | null;
  setActive: (v: { messageId: string; phase: "loading" | "playing" } | null) => void;
  /** Clear ONLY if `messageId` is still the active reading — the natural end
   *  (or cancel-fired onend) of an OLD clip must never erase the reading the
   *  user just started on another message. */
  clearIf: (messageId: string) => void;
};
const ReadAloudContext = createContext<ReadAloudState>({
  active: null,
  setActive: () => {},
  clearIf: () => {},
});

/** Generation token: every stop/start bumps it, and an in-flight gateway
 *  synthesis only plays if ITS generation is still current — a reply resolving
 *  after a stop, a chat switch or another read must stay silent (codex P2). */
let readGeneration = 0;

/** Stop every voice output (browser synthesis + gateway clip). */
function stopAllReading(): void {
  readGeneration++;
  stopSpeaking();
  stopGatewayAudio();
}

const UiPrefsContext = createContext<UiEffective>(DEFAULT_UI);
// Exported: RunStatus gates the live phase detail on the Tools toggle.
export function useUiPrefs(): UiEffective {
  return useContext(UiPrefsContext);
}


// Imperative turn-gate handle (see useConvexChatRuntime.TurnGate): lets the
// delete-assistant flow arm the SAME thinking placeholder + composer lock a
// send uses, from inside any message row.
const TurnGateContext = createContext<TurnGate | null>(null);

// Mid-turn QUEUE (Phase 1): the composer reads this to send a follow-up WHILE a
// turn is in flight. Null when no chat is mounted. Provided by ConvexChat from the
// runtime hook; consumed by the composer's while-running send button.
const QueueSendContext = createContext<
  | ((
      text: string,
      opts?: { mode?: FollowUpSendMode; immediate?: boolean },
    ) => Promise<boolean>)
  | null
>(null);

// Codex-style QUEUE DOCK: the mid-turn messages parked in the outbox, surfaced
// as editable/cancellable cards above the composer (QueuedDock.tsx consumes; the
// context and its types live in queueDockContext.ts).
export { QueueDockContext };
export type { QueueDockValue, QueuedTurnView };

// STOP button context: ends the chat's active turn (optimistic finalize) and
// best-effort kills the gateway run. Null when no chat is mounted.
const AbortTurnContext = createContext<(() => Promise<void>) | null>(null);
// Is the reader this conversation's OWNER? Deleting/regenerating a turn, branching
// and stopping a run are the owner's (the server refuses them to a guest): a guest
// is not offered a control whose every click fails.
const OwnerViewContext = createContext<boolean>(true);

// QUOTE-REPLY: the current chat id, provided to the message tree so the
// assistant gutter can stage a per-chat pending quote and the composer can
// read/clear ITS chat's entry (the store is keyed — no cross-chat leakage).
const QuoteChatIdContext = createContext<string | null>(null);


// MULTI-AGENT per-turn router context: the routing surface from the runtime hook
// (the entitled agent pool + selection + per-message attribution). Null when no
// chat is mounted. Consumed by the composer's agent selector and the per-message
// attribution chip.
type ChatRoutingValue = ChatRouting;
const ChatRoutingContext = createContext<ChatRoutingValue | null>(null);
function useChatRouting(): ChatRoutingValue | null {
  return useContext(ChatRoutingContext);
}

// The active charte's avatar tile, shared by the assistant message header AND the
// new-chat welcome (both under AssistantIdentityContext) so the two can't drift:
// uploaded logo (whole, contain) -> Atrium mark (default) -> initials (custom, no
// logo). `className` is the host tile (.oc-msg__avatar / .oc-emptystate__avatar).
function BrandAvatar({ className }: { className: string }) {
  const id = useAssistantIdentity();
  return (
    <div className={className} aria-hidden>
      {id.logoUrl ? (
        id.logoMasked ? (
          // Silhouette masked in --primary-foreground: auto-contrast on the tile in
          // both modes (color-agnostic), from the single uploaded logo.
          <span
            className="oc-avatar__img oc-avatar__img--mask"
            style={
              { "--oc-logo-url": `url("${id.logoUrl}")` } as CSSProperties
            }
          />
        ) : (
          <img className="oc-avatar__img" src={id.logoUrl} alt="" />
        )
      ) : id.isDefault ? (
        <AtriumMark className="oc-avatar__mark" />
      ) : (
        id.initials
      )}
    </div>
  );
}

export function ConvexChat({ chatId, focusMessageId }: ConvexChatProps) {
  const {
    runtime,
    turnGate,
    queueSend,
    abortTurn,
    routing,
    lastUserTurnQueued,
    queuedTurns,
    cancelQueued,
    withdrawGatewayQueued,
    gatewayOthers,
    initialLoading,
  } =
    useConvexChatRuntime({
    chatId,
  });
  // Phase 6: withdrawing an input the gateway queues needs `chat.abort {discardPendingInput}`
  // (2026.9.7+); below it the dock's gateway card shows no action.
  const { can: canWithdrawGateway } = useInstanceCapabilities(chatId as ConvexId<"chats"> | null);
  // (The delivery-latency recorder now runs INSIDE useConvexChatRuntime, where it can see
  // the active transport + the SSE samples to close segment C on the displayed leg — Phase 5.)
  // Resolved UI preferences (reactive): the single source for which interface
  // elements render. The composer "Outils" quick toggle writes through the same
  // single path (setUiPref), so it stays consistent with the Preferences panel.
  // `showTools` semantics: the ANALYSIS view toggle. ON shows the tool-activity
  // block (summary + click-to-expand detail) AND the Sources block; OFF is the
  // clean, content-focused view (both hidden, in-progress signal kept via
  // RunStatus). Default is OFF (clean) — see UI_PREF_CODE_DEFAULTS.
  const me = useQuery(api.me.getMe, { host: APP_HOST });
  const ui = (me?.ui?.effective as UiEffective | undefined) ?? DEFAULT_UI;
  // A GUEST of the conversation: the owner-only controls are not offered.
  const guestView =
    useQuery(
      api.messages.getSessionMeta,
      chatId ? { chatId: chatId as Id<"chats"> } : "skip",
    )?.viewerRole === "participant";
  const uiForReader = useMemo(
    () => (guestView ? { ...ui, showDelete: false, showReport: false } : ui),
    [guestView, ui],
  );
  const showTools = ui.showTools;

  // Resolve the assistant identity ONCE (see AssistantIdentityContext): the
  // charte graphique drives the AVATAR, and the responding AGENT drives the NAME
  // (multi-agent only — single-agent falls back to the brand label). getChatAgent
  // is the SAME subscription the header chip uses.
  //
  // The avatar TILE paints the logo on `--primary` (see .oc-msg__avatar /
  // .oc-emptystate__avatar), NOT the page background. For guaranteed contrast in
  // BOTH modes from a SINGLE asset, an alpha-defined logo is rendered as a
  // SILHOUETTE masked in `--primary-foreground` (the contrast colour the chart
  // guarantees against `--primary`) — colour-agnostic, exactly how the bundled
  // Atrium mark already auto-contrasts via currentColor. An opaque logo can't be
  // silhouetted, so it falls back to a plain <img>; `avatarLogoMode` then picks the
  // variant whose polarity best contrasts with the tile (system-safe: brandMode is
  // the client-resolved mode, and `--primary` itself flips per mode).
  const brandMode = useResolvedMode(me?.resolvedThemeMode);
  const brand = me?.resolvedChartBrand;
  const chartTokens = me?.resolvedChartTokens;
  const agentInfo = useQuery(
    api.agents.getChatAgent,
    chatId ? { chatId: chatId as Id<"chats"> } : "skip",
  );
  const agent = agentInfo?.multiAgent ? agentInfo.agent : null;
  const assistantIdentity = useMemo<AssistantIdentity>(() => {
    const label = brand?.label ?? "Atrium";
    const colors = chartTokens?.colors?.[brandMode];
    const avatarMode = avatarLogoMode(
      colors?.primary,
      colors?.["primary-foreground"],
      brandMode,
    );
    const avatar = pickAvatarLogo(brand, avatarMode);
    return {
      label,
      logoUrl: avatar?.url ?? null,
      logoMasked: avatar?.masked ?? false,
      isDefault: brand?.isDefault ?? true,
      initials: brandInitials(label),
      agentName: agent?.displayName ?? agent?.agentId ?? null,
      agentEmoji: agent?.emoji ?? null,
    };
  }, [brand, brandMode, chartTokens, agent]);
  // OPTIMISTIC (shared updater — see uiPrefOptimistic.ts): the toggle flips in the
  // local getMe cache IMMEDIATELY; the write + its getMe-invalidation cascade run
  // in the background instead of blocking the click.
  const setUiPref = useMutation(api.me.setUiPref).withOptimisticUpdate(
    uiPrefOptimisticUpdate,
  );

  // Not-found detection for a deep-linked chat. getSessionMeta returns `null` once
  // LOADED for a malformed/deleted chat (and `undefined` while still loading), so
  // `meta === null` with a chatId present means "this conversation does not exist"
  // — we render a clean in-shell message instead of an empty thread. (The backend
  // queries tolerate a malformed id via normalizeId, so this never throws.)
  const meta = useQuery(
    api.messages.getSessionMeta,
    chatId ? { chatId: chatId as Id<"chats"> } : "skip",
  );
  const notFound = chatId !== null && meta === null;
  /** The two identity scalars the panel arbitration needs, read here so the
   *  callbacks below can close over values rather than over a viewer object
   *  rebuilt every render. */
  const meUserId = (me?.userId as string | undefined) ?? "";
  const chatIdStr = (chatId as string | null) ?? null;

  // Sources panel as an INTEGRATED, resizable right COLUMN (not an overlay): the
  // conversation stays visible + interactive on the left while the user reads the
  // sources. A per-message chip opens it (via SourcesPanelContext); it pins to
  // that message until closed or another chip is clicked, and resets on chat
  // switch. Mobile (< 767px) falls back to the overlay drawer (no 3rd column).
  const isMobile = useIsMobile();
  // The room the conversation and the column share. Only the NARROW threshold is
  // decided here now (column, or sheet over the conversation); the column's own
  // width lives with the column, in `PinnedPanelDock`.
  const room = useWorkspaceRoom();
  // THE RIGHT-HAND PANEL LIVES IN ONE PLACE, and it is not here.
  //
  // What is open, where it came from, and whether it is pinned all belong to the
  // `pinnedPanel` store, and the persistent column (`PinnedPanelDock`) is the
  // only surface that draws it. This component no longer keeps its own copy: it
  // used to, and pinning then had to HAND the reading from this column to that
  // one — a handover between two components is an unmount, so a PDF open at page
  // 15 came back at page 1. Unpinning handed it back, except this column had
  // already let go, so the panel vanished instead. One record, one mount.
  //
  // What is left here: the openers the conversation's own controls call, and the
  // active-chip state they read back.
  const pinnedPanel = useSyncExternalStore(
    subscribePinnedPanel,
    getPinnedPanel,
    getPinnedPanel,
  );
  // WHO is looking. Passed whole to every arbitration so no call site can omit
  // the identity check (the store outlives React; a panel opened under another
  // identity must never be drawn).
  const viewer = { userId: meUserId, chatId: chatIdStr };
  // THIS conversation's open panel — null when the record belongs to another
  // conversation (pinned from elsewhere and merely visible here) or to another
  // identity. That is what the chips must read: marking one active here for a
  // reading that came from another thread points at the wrong message.
  const openHere = panelOpenHere(pinnedPanel, viewer);
  const chatInstanceName = agentInfo?.agent?.instanceName ?? null;
  /** Open a reading in the one column. Every opener funnels through this, so the
   *  origin and the owner are captured once and cannot be omitted. */
  const openInPanel = useCallback(
    (kind: PinnedPanelKind, params: Record<string, unknown>) => {
      openPanel({
        kind,
        ownerUserId: meUserId,
        originChatId: chatIdStr,
        originLabel: meta?.title || m.chat_conversation_fallback(),
        params,
      });
    },
    [meUserId, chatIdStr, meta?.title],
  );
  /** Close it, but only if the reading being closed is the one this conversation
   *  opened: a panel pinned from ANOTHER conversation is on screen here, and a
   *  chip's close in this thread must not reach across and dismiss it. */
  const closeIfOpenHere = useCallback(() => {
    if (openHere !== null) releasePinnedPanel(openHere.pinId);
  }, [openHere]);
  const activeSourcesMessageId =
    openHere?.kind === "sources" ? (openHere.params.messageId as string) : null;
  const activeSubAgentKey =
    openHere?.kind === "subagent" ? (openHere.params.childKey as string) : null;
  const activeDoc =
    openHere?.kind === "document" ? (openHere.params.doc as ViewerDoc) : null;
  const activeCron =
    openHere?.kind === "cron"
      ? (openHere.params as unknown as {
          instanceName: string;
          jobId: string | null;
          part: CronPartView;
          occurrenceId: string;
        })
      : null;
  // Sources + the sub-agent panel + the document viewer + the cron detail SHARE
  // one right column (mutually exclusive): opening one replaces the others, so
  // there is never a second column. Each keeps its own resizable width.
  const sourcesApi = useMemo<SourcesPanelApi>(
    () => ({
      activeMessageId: activeSourcesMessageId,
      openFor: (id) => openInPanel("sources", { messageId: id }),
      close: closeIfOpenHere,
    }),
    [activeSourcesMessageId, openInPanel, closeIfOpenHere],
  );
  const subAgentLabel = assistantDisplayName(assistantIdentity);
  const subAgentApi = useMemo<SubAgentPanelApi>(
    () => ({
      activeChildKey: activeSubAgentKey,
      openFor: (key) =>
        openInPanel("subagent", {
          childKey: key,
          parentAgentLabel: subAgentLabel,
        }),
      close: closeIfOpenHere,
    }),
    [activeSubAgentKey, subAgentLabel, openInPanel, closeIfOpenHere],
  );
  // Composer -> viewer bridge (collaborative documents "use in prompt").
  // THE shared ref, not a fresh one: the document viewer now lives in the
  // persistent column, a SIBLING of this component, so a ref created here would
  // never reach it and "use in prompt" would be dead on every document. Cleared
  // on unmount so a torn-down composer never leaves a stale contract behind for
  // a viewer that outlives it.
  const promptBridgeRef = sharedPromptBridge;
  useEffect(
    () => () => {
      promptBridgeRef.current = null;
    },
    [promptBridgeRef],
  );
  const docViewerApi = useMemo<DocumentViewerApi>(
    () => ({
      activeDoc,
      openFor: (doc) => openInPanel("document", { doc }),
      // "Open the newer version" REWRITES the open reading rather than opening a
      // fresh one: the panel stays mounted, and a pinned document stays pinned
      // through a version change. Opening anew would drop the pin and rebuild
      // the viewer — the very unmount this design removes.
      openNewerVersion: (doc) => {
        if (openHere !== null) setPinnedParams(openHere.pinId, { doc });
        else openInPanel("document", { doc });
      },
      close: closeIfOpenHere,
    }),
    [activeDoc, openHere, openInPanel, closeIfOpenHere],
  );
  const cronApi = useMemo<CronDetailApi>(
    () => ({
      active: activeCron,
      openFor: (part, routedInstanceName, occurrenceId) => {
        const instanceName = routedInstanceName ?? chatInstanceName;
        if (instanceName === null) return; // no resolvable gateway — no panel
        openInPanel("cron", {
          instanceName,
          jobId: part.jobId ?? null,
          part,
          occurrenceId,
        });
      },
      close: closeIfOpenHere,
    }),
    [activeCron, chatInstanceName, openInPanel, closeIfOpenHere],
  );
  const sourcesOpen = activeSourcesMessageId !== null;
  const subAgentOpen = activeSubAgentKey !== null;
  const docViewerOpen = activeDoc !== null;
  const cronOpen = activeCron !== null;
  /** Which content this conversation currently has open, or null. */
  const openKind: PinnedPanelKind | null = openHere?.kind ?? null;
  const openParams: Record<string, unknown> | null = openHere?.params ?? null;
  const shownIdentity =
    openKind === null ? null : panelIdentity(openKind, openParams ?? {});
  const columnOpen = cronOpen || docViewerOpen || subAgentOpen || sourcesOpen;
  const columnMin = docViewerOpen ? 380 : subAgentOpen ? 320 : 300;
  // TOO NARROW FOR A COLUMN AT ALL. An explicit open must always show something
  // — nobody clicks a source chip to watch nothing happen — but a column that
  // cannot stand beside the thread is not the way to show it: below the floor,
  // the panel takes the presentation it already has on a phone, a sheet over the
  // conversation. That sheet is the ONLY panel this component still renders; the
  // column itself belongs to `PinnedPanelDock`, and a PINNED reading is never
  // shown as a sheet (the dock keeps it mounted and hidden instead), so the two
  // can never be live at once.
  const columnFits = openKind === null || panelFitsBeside(room, columnMin);
  const asSheet =
    columnOpen && (isMobile || !columnFits) && openHere?.pinned !== true;
  // Per-instance voice settings for THIS chat (read-aloud language/rate/auto).
  // One query at the root; the read-aloud button, the mic and the auto-reader
  // consume it via context.
  const voiceCfgRaw = useQuery(
    api.voice.voiceConfigForChat,
    chatId ? { chatId } : "skip",
  ) as ChatVoiceConfig | undefined;
  const [readingActive, setReadingActive] = useState<
    { messageId: string; phase: "loading" | "playing" } | null
  >(null);
  const readAloudState = useMemo<ReadAloudState>(
    () => ({
      active: readingActive,
      setActive: setReadingActive,
      clearIf: (messageId) =>
        setReadingActive((cur) =>
          cur?.messageId === messageId ? null : cur,
        ),
    }),
    [readingActive],
  );
  // Chat switch: never carry a reading (or its audio) into another chat.
  useEffect(() => {
    stopAllReading();
    setReadingActive(null);
  }, [chatId]);
  const voiceCfg = useMemo<ChatVoiceConfig & { loaded: boolean }>(
    () =>
      voiceCfgRaw
        ? { ...voiceCfgRaw, loaded: true }
        : {
            enabled: false,
            lang: "auto",
            rate: 1,
            autoRead: false,
            engine: "browser",
            loaded: false,
          },
    [voiceCfgRaw],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <VoiceConfigContext.Provider value={voiceCfg}>
      <ReadAloudContext.Provider value={readAloudState}>
      <TurnGateContext.Provider value={turnGate}>
      <QueueSendContext.Provider value={queueSend}>
      <QueueDockContext.Provider
        value={{
          queuedTurns,
          cancelQueued,
          withdrawGatewayQueued,
          canWithdrawGateway: canWithdrawGateway("discardPendingInput"),
          gatewayOthers,
        }}
      >
      <QuoteChatIdContext.Provider value={chatId}>
      <AbortTurnContext.Provider value={guestView ? null : abortTurn}>
      <OwnerViewContext.Provider value={!guestView}>
      <QueuedTurnContext.Provider value={lastUserTurnQueued}>
      <ChatRoutingContext.Provider value={routing}>
      <UiPrefsContext.Provider value={uiForReader}>
      <AssistantIdentityContext.Provider value={assistantIdentity}>
      <SourcesPanelContext.Provider value={sourcesApi}>
      <SubAgentPanelContext.Provider value={subAgentApi}>
      <CronDetailContext.Provider value={cronApi}>
      <PromptBridgeContext.Provider value={promptBridgeRef}>
    <DocumentViewerContext.Provider value={docViewerApi}>
      <LightboxProvider>
        <div className="oc-chat">
          <div className="oc-chat__convo">
            {chatId ? (
              notFound ? (
                <ChatNotFound />
              ) : (
                <ChatThread
                  chatId={chatId}
                  showTools={showTools}
                  onToggleTools={() =>
                    void setUiPref({ key: "showTools", value: !showTools })
                  }
                  focusMessageId={focusMessageId ?? null}
                  initialLoading={initialLoading}
                />
              )
            ) : (
              <div className="oc-empty">{m.chat_empty_select()}</div>
            )}
          </div>
        </div>
        {/* DESKTOP: the resizable column is `PinnedPanelDock`, a sibling of this
            whole shell — one mount for the reading, pinned or not. What follows
            is the NARROW presentation only: a phone, or a window too tight for a
            readable thread beside a column. */}
        {sourcesOpen && asSheet ? (
          <Sheet open onOpenChange={(o) => { if (!o) sourcesApi.close(); }}>
            {/* The panel closes itself (its own ✕): the sheet's would be a second
                one on top of it (lot 9, C3). */}
            <SheetContent side="right" className="oc-sources-panel-sheet" showCloseButton={false}>
              <PanelBodyBoundary
                key={shownIdentity ?? "none"}
                onClose={closeIfOpenHere}
              >
                <SourcesPanelContent
                  messageId={activeSourcesMessageId as string}
                  onClose={sourcesApi.close}
                />
              </PanelBodyBoundary>
            </SheetContent>
          </Sheet>
        ) : null}
        {subAgentOpen && asSheet ? (
          <Sheet open onOpenChange={(o) => { if (!o) subAgentApi.close(); }}>
            {/* The panel closes itself (its own ✕): the sheet's would be a second
                one on top of it (lot 9, C3). */}
            <SheetContent side="right" className="oc-sources-panel-sheet" showCloseButton={false}>
              <PanelBodyBoundary
                key={shownIdentity ?? "none"}
                onClose={closeIfOpenHere}
              >
                <SubAgentPanelContent
                  chatId={chatId as string}
                  childKey={activeSubAgentKey as string}
                  onClose={subAgentApi.close}
                  parentAgentLabel={assistantDisplayName(assistantIdentity)}
                />
              </PanelBodyBoundary>
            </SheetContent>
          </Sheet>
        ) : null}
        {cronOpen && asSheet ? (
          <Sheet open onOpenChange={(o) => { if (!o) cronApi.close(); }}>
            {/* The panel closes itself (its own ✕): the sheet's would be a second
                one on top of it (lot 9, C3). */}
            <SheetContent side="right" className="oc-sources-panel-sheet" showCloseButton={false}>
              <PanelBodyBoundary
                key={shownIdentity ?? "none"}
                onClose={closeIfOpenHere}
              >
                <CronDetailContent
                  instanceName={(activeCron as { instanceName: string }).instanceName}
                  part={(activeCron as { part: CronPartView }).part}
                  onClose={cronApi.close}
                />
              </PanelBodyBoundary>
            </SheetContent>
          </Sheet>
        ) : null}
        {docViewerOpen && asSheet ? (
          <Sheet open onOpenChange={(o) => { if (!o) docViewerApi.close(); }}>
            <SheetContent
              side="right"
              className="oc-sources-panel-sheet oc-docviewer-sheet"
              showCloseButton={false}
            >
              <PanelBodyBoundary
                key={shownIdentity ?? "none"}
                onClose={closeIfOpenHere}
              >
                <DocumentViewerContent
                  doc={activeDoc as ViewerDoc}
                  chatId={chatId as string}
                  onClose={docViewerApi.close}
                />
              </PanelBodyBoundary>
            </SheetContent>
          </Sheet>
        ) : null}
      </LightboxProvider>
      </DocumentViewerContext.Provider>
    </PromptBridgeContext.Provider>
      </CronDetailContext.Provider>
      </SubAgentPanelContext.Provider>
      </SourcesPanelContext.Provider>
      </AssistantIdentityContext.Provider>
      </UiPrefsContext.Provider>
      </ChatRoutingContext.Provider>
      </QueuedTurnContext.Provider>
      </OwnerViewContext.Provider>
      </AbortTurnContext.Provider>
      </QuoteChatIdContext.Provider>
      </QueueDockContext.Provider>
      </QueueSendContext.Provider>
      </TurnGateContext.Provider>
      </ReadAloudContext.Provider>
      </VoiceConfigContext.Provider>
    </AssistantRuntimeProvider>
  );
}

// Clean, in-application "conversation not found" state for a stale/typo'd deep
// link (the backend returns not-found rather than throwing, so the user never
// sees the router's raw error screen). Stays inside the app shell (sidebar +
// top bar remain) and offers a way forward.
function ChatNotFound() {
  const navigate = useNavigate();
  return (
    <div className="oc-notfound" role="status">
      <div className="oc-notfound__icon" aria-hidden>
        <Search size={28} />
      </div>
      <h2 className="oc-notfound__title">{m.chat_notfound_title()}</h2>
      <p className="oc-notfound__body">{m.chat_notfound_body()}</p>
      <button
        type="button"
        className="oc-notfound__cta"
        onClick={() => void navigate({ to: "/" })}
      >
        <Plus size={16} aria-hidden />
        {m.chat_new_conversation()}
      </button>
    </div>
  );
}

// Deep-link to a specific message (`?m=<id>`): scroll it into view + flash a
// highlight. The list loads async and the target may be ABSENT (regenerated /
// deleted / older than the loaded window) — so we poll briefly then give up
// gracefully (the feedback bell still shows the frozen message text). The `?m`
// param is cleared after a hit so a re-render / browser-back doesn't re-jump.
// Highlight every occurrence of the searched terms INSIDE the focused message,
// via the CSS Custom Highlight API — zero DOM mutation (safe over rendered
// markdown). Feature-detected: absent support (older Firefox) degrades to the
// message flash alone. Cleared on unmount/renav.
function highlightTermsIn(el: HTMLElement, terms: string[]): (() => void) | null {
  const registry = (
    CSS as unknown as { highlights?: Map<string, unknown> }
  ).highlights;
  const HighlightCtor = (
    window as unknown as { Highlight?: new (...r: Range[]) => unknown }
  ).Highlight;
  if (!registry || !HighlightCtor) return null;
  const needles = terms.map((t) => t.toLowerCase()).filter((t) => t.length >= 2);
  if (needles.length === 0) return null;
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    const lower = text.toLowerCase();
    for (const needle of needles) {
      let at = lower.indexOf(needle);
      while (at !== -1) {
        const r = document.createRange();
        r.setStart(node, at);
        r.setEnd(node, at + needle.length);
        ranges.push(r);
        if (ranges.length >= 200) break; // bounded (pathological repeats)
        at = lower.indexOf(needle, at + needle.length);
      }
      if (ranges.length >= 200) break;
    }
    if (ranges.length >= 200) break;
  }
  if (ranges.length === 0) return null;
  registry.set("oc-search-terms", new HighlightCtor(...ranges));
  return () => registry.delete("oc-search-terms");
}

function useFocusMessage(
  chatId: ConvexId<"chats">,
  focusMessageId: string | null,
) {
  useEffect(() => {
    if (!focusMessageId) return;
    let cancelled = false;
    let tries = 0;
    let timer = 0;
    let clearHighlight: (() => void) | null = null;
    const attempt = () => {
      if (cancelled) return;
      const el = document.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(focusMessageId)}"]`,
      );
      if (el) {
        // The queued cards' follow would take this smooth scroll back (queueReserve.ts).
        stopReserveFollow(el.closest<HTMLElement>(".oc-thread__viewport"));
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        // CSS-class flash (re-add to retrigger the keyframes). We do NOT clear the
        // `?m` param here — the navigate caused a thread REMOUNT that discarded
        // the class before it could paint (verified). The effect only re-runs when
        // focusMessageId/chatId change, so leaving `?m` is harmless.
        el.classList.remove("oc-msg--highlight");
        void el.offsetWidth; // reflow so re-adding restarts the animation
        el.classList.add("oc-msg--highlight");
        window.setTimeout(() => el.classList.remove("oc-msg--highlight"), 2400);
        const terms = takePendingFocusTerms(focusMessageId);
        if (terms) {
          clearHighlight = highlightTermsIn(el, terms.split(/\s+/).filter(Boolean));
        }
        return;
      }
      if (tries++ < 40) timer = window.setTimeout(attempt, 150); // ~6s window
    };
    // Run after paint so the just-mounted thread is in the DOM.
    timer = window.setTimeout(attempt, 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      clearHighlight?.();
    };
    // chatId is intentionally a dep so re-opening another chat re-runs.
  }, [chatId, focusMessageId]);
}

// Conversation LOADING skeleton: ghost bubbles shown while the first
// listByChat response for this chat is in flight. Without it a content-heavy
// chat renders as an EMPTY thread for the seconds the payload takes ("is
// anything happening?"), then the content pops in. Ghost widths alternate to
// read as a real exchange; shimmer respects prefers-reduced-motion; the
// container is a polite live region so SR users hear the state once.
function ChatLoadingSkeleton() {
  return (
    <div
      className="oc-thread-skeleton"
      role="status"
      aria-label={m.chat_loading()}
    >
      {[72, 38, 84, 56, 64].map((w, i) => (
        <div
          key={i}
          className={`oc-thread-skeleton__row${i % 2 ? " oc-thread-skeleton__row--user" : ""}`}
        >
          <span
            className="oc-thread-skeleton__bubble"
            style={{ width: `${w}%` }}
          />
        </div>
      ))}
    </div>
  );
}


/** Positions the thread on open. Rendered INSIDE `BookmarksProvider` because that is
 *  where the marks live, and as a component rather than a hook call in the parent for the
 *  same reason: the provider has to be mounted first. */
function ThreadLanding(props: {
  chatId: ConvexId<"chats">;
  ready: boolean;
  focusMessageId: string | null;
}) {
  useThreadLanding({
    chatId: props.chatId,
    ready: props.ready,
    focusMessageId: props.focusMessageId,
  });
  return null;
}

// Each bubble behind its own TornMessageBoundary: a bubble read through a thread store
// that was swapped under it (conversation switch mid-stream) renders nothing for that
// frame instead of taking the page down (0.103.1). Module-level: a new object per render
// would remount every bubble.
const THREAD_MESSAGE_COMPONENTS = {
  UserMessage: () => (
    <TornMessageBoundary>
      <UserMessage />
    </TornMessageBoundary>
  ),
  AssistantMessage: () => (
    <TornMessageBoundary>
      <AssistantMessage />
    </TornMessageBoundary>
  ),
  SystemMessage: () => (
    <TornMessageBoundary>
      <SystemMessage />
    </TornMessageBoundary>
  ),
};

function ChatThread({
  chatId,
  showTools,
  onToggleTools,
  focusMessageId,
  initialLoading,
}: {
  chatId: ConvexId<"chats">;
  showTools: boolean;
  onToggleTools: () => void;
  focusMessageId: string | null;
  initialLoading: boolean;
}) {
  // Chat availability gate: if the bridge is down/erroring (active health poll),
  // grey out the composer and show a banner BEFORE a turn is persisted — the
  // user never sends a message that cannot reach the agent. Fail-open: while
  // health is unknown (undefined / known:false) we do NOT block. The
  // failDispatch error bubble remains the backstop for a send that slips through.
  const avail = useQuery(api.bridgeHealth.getBridgeAvailability, {
    chatId: chatId as Id<"chats">,
  });
  // GATEWAY OUTAGE (target-scoped): the bridge is up but a gateway target errors —
  // informational + NON-blocking (the anti-deadlock rule: one gateway must never
  // lock the composer). TWO scopes, two consumers (codex P2):
  //   - ACTIVE turn (RunStatus label): the chatId-only query — server-side it
  //     follows the LAST SEND's routing (the turn the spinner belongs to).
  //   - NEXT send (the warning banner + the availability BLOCK): scoped to the
  //     agent the COMPOSER currently targets — the first agent the message
  //     mentions, else the primary — so addressing an agent on a DOWN instance
  //     greys the composer even when the chat's current instance is healthy, and
  //     addressing a healthy one un-greys a chat whose primary is down. Convex
  //     dedupes the two subscriptions when there is no target (identical args).
  const routing = useChatRouting();
  const nextTarget = routing?.nextTarget ?? null;
  const availNext = useQuery(api.bridgeHealth.getBridgeAvailability, {
    chatId: chatId as Id<"chats">,
    ...(nextTarget
      ? {
          routedAgent: {
            instanceName: nextTarget.instanceName,
            agentId: nextTarget.agentId,
          },
        }
      : {}),
  });
  // BLOCK on the NEXT send's target (availNext), not the chat's current instance:
  // addressing a down instance must grey the composer BEFORE the send, and with no
  // target availNext === the chatId-only query, so the common case is unchanged.
  // Fail-open while unknown (undefined).
  const unavailable = availNext && !availNext.available ? availNext : null;
  // The gateway runs a version NOBODY has put through the validation bench (W10/G7).
  // The capability set is FROZEN at the last validated profile, so nothing breaks —
  // but the reader deserves to know their gateway is beyond what we have exercised.
  // Read from the chat's own compat row, the same source the capability gates use.
  // Scoped to the NEXT send's target, exactly like `availNext` above: addressing an
  // agent on an instance beyond the validated range must say so BEFORE the send,
  // and removing its mention must clear it.
  const { beyondValidated, gatewayVersion: beyondVersion } =
    useInstanceCapabilities(
      chatId as ConvexId<"chats">,
      nextTarget
        ? { instanceName: nextTarget.instanceName, agentId: nextTarget.agentId }
        : null,
    );
  const gatewayDegraded = avail?.available === true && avail.degraded === true;
  const gatewayDegradedNext =
    availNext?.available === true && availNext.degraded === true;
  // READ-ONLY: the chat is bound to an agent the user is no longer entitled to
  // (an admin narrowed their set). Lock the composer + show a reason so the user
  // understands WHY they cannot send (the dispatch also enforces it server-side).
  const agentInfo = useQuery(api.agents.getChatAgent, {
    chatId: chatId as Id<"chats">,
  });
  const readOnly = agentInfo?.readOnly === true;
  // Is the reader a GUEST of this conversation (someone else's chat)? Decides the
  // read-only copy. Same subscription the header holds; Convex dedupes it.
  const viewerIsGuest =
    useQuery(api.messages.getSessionMeta, { chatId: chatId as Id<"chats"> })
      ?.viewerRole === "participant";
  // Is a voice call up on this chat? Owned HERE because the gate is resolved here
  // and TalkControl — which knows the phase — lives two levels down in the
  // composer. The setter is a useState setter, so its identity is stable and the
  // child's effect does not re-fire on every render.
  const [talkCallActive, setTalkCallActive] = useState(false);
  // …and what the SERVER sees. The local flag is this tab's TalkControl: it is false
  // after a reload and false in a second tab, and the selector then looked open while
  // every send came back TALK_CALL_ACTIVE. Either source counts as "on a call".
  const serverCall = useQuery(api.talk.chatCallState, {
    chatId: chatId as Id<"chats">,
  });
  // The agent selector's verdict, resolved HERE and passed down — not re-derived in
  // the composer. Two consumers read it (the selector itself, and the unreachable
  // banner, whose copy points at the selector and must not point at a control the
  // gate has closed), and two copies of this rule would drift.
  const agentGate = resolveAgentSelectorGate({
    // A live voice call pins this chat's agent (see the gate). Lifted from
    // TalkControl, which owns the phase; the server refuses the switch too.
    callActive: talkCallActive || serverCall?.active === true,
    // …and WHO is on it, so the locked control names the agent the CALL is on rather
    // than this tab's local pick (codex P2, pass 5).
    onCall:
      serverCall?.active === true &&
      serverCall.instanceName !== undefined &&
      serverCall.agentId !== undefined
        ? {
            instanceName: serverCall.instanceName,
            agentId: serverCall.agentId,
          }
        : null,
    unavailable: unavailable !== null,
    readOnly,
    multiAgent: routing?.multiAgent === true,
    // SELECTABLE agents, not pool size. The picker renders a gateway-deleted agent
    // as a disabled row, so a pool made only of those would light the escape hatch
    // up with nothing behind it (codex pass 3) — an active control with no possible
    // action, which is the same lie in a new place.
    poolSize: (routing?.pool ?? []).filter((a) => a.state !== "deleted").length,
  });
  // Is switching agent actually OFFERED to this reader? The gate answers BOTH halves
  // (rendered at all, and usable) — reading `multiAgent` here again is what let the
  // component and the banner disagree.
  const agentSwitchOffered = !agentGate.hidden && !agentGate.disabled;
  const bannerKind = chatBannerKind({
    readOnly,
    unavailable: unavailable !== null,
    degraded: gatewayDegradedNext,
    beyondValidated,
  });
  // Held-dictation dock chip: the REAL conversation title, from the TARGETED
  // getSessionMeta query (already subscribed here — Convex dedupes) rather
  // than the sidebar's bounded listChats window, which deliberately omits
  // old conversations opened via search/deep link (codex P2).
  const metaForTitle = useQuery(api.messages.getSessionMeta, {
    chatId: chatId as Id<"chats">,
  }) as { title?: string | null } | null | undefined;
  const chatTitleForDock = metaForTitle?.title ?? "";
  // The chat is ALSO busy when a sub-agent it spawned is still running: the parent
  // turn has finalized but the bridge is one-turn-per-session, so a follow-up must
  // be HELD (queued) — and that hold made VISIBLE in the composer. Owner-scoped +
  // reactive; Convex dedupes this with the sub-agent monitor's / AssistantEmptyState's
  // identical subscription, so it is one network query (returns [] for the common
  // no-sub-agent chat). When the child terminalizes, this flips false and the
  // composer's held state clears (the server drains the queued message).
  const subAgentRows = useQuery(api.subAgents.listSubAgents, {
    chatId: chatId as Id<"chats">,
  }) as SubAgentRow[] | undefined;
  const subAgentBusy = hasRunningSubAgent(subAgentRows ?? []);
  // Background-task engagements verify against the GATEWAY's task registry
  // while they spin (30s cadence + once on sight): the indicator reflects
  // the registry's truth — a task whose delivery frame was missed (bridge
  // restart, dropped wake) still settles instead of spinning forever.
  const reconcileTasks = useAction(api.subAgents.reconcileTaskEngagements);
  const hasRunningTask = (subAgentRows ?? []).some(
    (r) => (r as { kind?: string }).kind === "task" && r.status === "running",
  );
  // GRACE window: a sequential chain starts its next task INSIDE the previous
  // delivery run, invisibly (no ack ever reaches the bridge) — for a few
  // minutes after the last task activity the registry is the only witness,
  // so the poll keeps running (its discovery adopts the next link, which
  // re-lights the indicator). Expired + nothing running → the interval stops.
  // The window is armed on the LOCAL clock when the server activity stamp
  // CHANGES (comparing a server updatedAt to Date.now() would kill — or
  // eternalize — the window on a skewed client, same reasoning as the local
  // deliveringSince cap below).
  const TASK_POLL_GRACE_MS = 4 * 60_000;
  const lastTaskActivityAt = (subAgentRows ?? []).reduce(
    (max, r) =>
      (r as { kind?: string }).kind === "task" && r.updatedAt > max
        ? r.updatedAt
        : max,
    0,
  );
  const taskGraceRef = useRef<{
    chatId: string | null;
    seenStamp: number;
    armedAtLocal: number;
  }>({ chatId: null, seenStamp: 0, armedAtLocal: 0 });
  // The component is REUSED across chat switches: without this reset the new
  // chat's first (historical) stamp would differ from the previous chat's and
  // wrongly arm four minutes of probes — and a still-armed window would even
  // probe the new chat before its rows load.
  if (taskGraceRef.current.chatId !== (chatId ?? null)) {
    taskGraceRef.current = {
      chatId: chatId ?? null,
      seenStamp: 0,
      armedAtLocal: 0,
    };
  }
  if (
    lastTaskActivityAt > 0 &&
    taskGraceRef.current.seenStamp !== lastTaskActivityAt
  ) {
    // FIRST sight arms ONLY for RECENT activity (wide 10-min tolerance on
    // the client clock — the cost of a skewed clock here is a few pointless
    // probes or a missed resume, never a wrong signal): a reload mid-chain
    // must resume probing for the invisible next link, while a months-old
    // stamp on a historical thread must not open four minutes of pointless
    // probes. Later CHANGES always arm (live activity under observation).
    const first = taskGraceRef.current.seenStamp === 0;
    const recent = Date.now() - lastTaskActivityAt < 10 * 60_000;
    taskGraceRef.current = {
      chatId: chatId ?? null,
      seenStamp: lastTaskActivityAt,
      armedAtLocal: first && !recent ? 0 : Date.now(),
    };
  }
  const inTaskGraceWindow =
    taskGraceRef.current.armedAtLocal > 0 &&
    Date.now() - taskGraceRef.current.armedAtLocal < TASK_POLL_GRACE_MS;
  useEffect(() => {
    if ((!hasRunningTask && !inTaskGraceWindow) || !chatId) return;
    let cancelled = false;
    // In-flight lock: a probe can take up to ~50s on a cold gateway — the
    // 30s cadence must never stack concurrent operator connections.
    let inFlight = false;
    let t: number | undefined;
    const tick = () => {
      if (cancelled || inFlight) return;
      // The deadline is read from the REF at tick time: every reconcile
      // refresh bumps the rows' updatedAt (re-arming the window), and a
      // dependency on the armed timestamp would REMOUNT this effect on each
      // probe — an immediate tick() loop of back-to-back operator
      // connections. The booleans below only flip on real state changes.
      // Expired → SKIP (never clearInterval here: later activity can re-arm
      // the ref without flipping the rendered booleans, and a killed
      // interval would then never restart). The idle tick is a no-op; the
      // effect unmounts on the next render once the window is truly over.
      const deadline = taskGraceRef.current.armedAtLocal + TASK_POLL_GRACE_MS;
      if (!hasRunningTask && Date.now() > deadline) {
        return;
      }
      inFlight = true;
      void reconcileTasks({ chatId: chatId as Id<"chats"> })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    tick();
    t = window.setInterval(tick, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the armed
    // timestamp is deliberately read through the ref (see comment above).
  }, [hasRunningTask, inTaskGraceWindow, chatId, reconcileTasks]);
  // Thread-level "still working" indicator — INDEPENDENT of the Tools toggle:
  // in the clean view the sub-agent block is hidden, so without this the user
  // sees a settled reply and NOTHING while the sub-agent still works (or while
  // the gateway composes the follow-up delivery). Hidden whenever a message is
  // actively streaming (that bubble already carries its own dots).
  // NO `as` cast here on purpose. This used to restate the query's return shape by
  // hand, which meant the compiler stopped checking it: the copy silently went stale the
  // moment the query grew a field, and `progressSummary` was invisible to the client
  // even though the server sent it. A hand-kept mirror of a derivable type is the same
  // defect as a hand-kept list — it is correct until someone changes the source.
  const turnActivity = useQuery(api.subAgents.turnActivity, {
    chatId: chatId as Id<"chats">,
  });
  // PROJECTION `on`: the waiting signal is a quiet status line — no animation (prod report
  // prod-ms7dc0ne…, Olivier's call); it ends on the resume (subAgents.turnActivity).
  const followUp = useFollowUpState(chatId as Id<"chats">);
  const quietActivity = followUp !== null;
  // "A message is actively streaming" read from the MESSAGES' own status, the
  // way the runtime already reads it — not from the presence of a live-text row.
  // The two are not the same fact: `getStreamingText` returns every row of the
  // chat without consulting its message, and the stuck-stream watchdog documents
  // that a row can outlive its message's terminal status until it is swept.
  // Approximating the status by the row meant that, in that state, this said
  // "something is streaming" while nothing was — and the whole activity signal
  // (this pill AND the clock the block carries, which now follows it) went dark
  // for as long as the orphan row lasted, with delegated work still running.
  // Convex dedupes this subscription with the runtime's identical one.
  const threadMessages = useQuery(api.messages.listByChat, {
    chatId: chatId as Id<"chats">,
  }) as { status?: string; role?: string; orderTime?: number; _creationTime?: number }[] | undefined;
  const anyStreaming = threadStreaming(threadMessages);
  // LOCAL expiry of the running signal: Date.now() is not a reactive Convex
  // dependency, so a dead child's row keeps `running:true` cached client-side
  // until the reaper writes. The query ships the remaining display TTL —
  // arm a local timer for it (re-armed on every reactive re-run; a live
  // child's activity keeps refreshing the row, so the timer never fires).
  const runningTtl = turnActivity?.runningTtlRemainingMs ?? null;
  const [runningExpired, setRunningExpired] = useState(false);
  useEffect(() => {
    setRunningExpired(false);
    if (turnActivity?.running !== true || runningTtl === null) return;
    const t = window.setTimeout(() => setRunningExpired(true), runningTtl);
    return () => window.clearTimeout(t);
  }, [turnActivity?.running, runningTtl, chatId]);
  const runningLive = turnActivity?.running === true && !runningExpired;
  // ONE duration for BOTH renders. Withheld only on the bottom fallback, the
  // anchored indicator kept showing a detached task's age — and the anchored path
  // is the NORMAL one for the production case (the bubble is mounted), so the
  // 47-hour clock survived the fix that was meant to remove it (codex P1).
  const visibleWorkingSince =
    turnActivity?.detachedTask === true
      ? null
      : (turnActivity?.workingSince ?? null);
  // The display gate, window and all (useDeliveringSignal): in projection `on` it is
  // driven by facts only — the resume naming the child, or a newer user message.
  const { showTurnActivity } = useDeliveringSignal({
    chatId,
    projected: quietActivity,
    anyStreaming,
    runningLive,
    deliveringSince: turnActivity?.deliveringSince ?? null,
    deliveringTtlRemainingMs: turnActivity?.deliveringTtlRemainingMs ?? null,
    lastUserAt: lastUserTurnAt(threadMessages),
    gatewayWorkingUntil: followUp?.workingUntil ?? null,
    runningSince: visibleWorkingSince,
  });
  // Anchor the indicator under the WORKING bubble when that bubble is
  // actually mounted (a >window-old anchor degrades to the bottom fallback,
  // never to a lost signal). DOM-checked on a slow tick: bounded to the
  // active-work period, and remount races self-heal on the next tick.
  const anchorId = turnActivity?.anchorMessageId ?? null;
  const [anchorMounted, setAnchorMounted] = useState(false);
  useEffect(() => {
    if (!showTurnActivity || anchorId === null) {
      setAnchorMounted(false);
      return;
    }
    const check = () =>
      setAnchorMounted(
        document.querySelector(
          `[data-message-id="${CSS.escape(anchorId)}"]`,
        ) !== null,
      );
    check();
    const t = window.setInterval(check, 2000);
    return () => window.clearInterval(t);
  }, [showTurnActivity, anchorId]);
  const anchoredActivity =
    showTurnActivity && anchorId !== null && anchorMounted
      ? {
          messageId: anchorId,
          running: runningLive,
          workingSince: visibleWorkingSince,
          quiet: quietActivity,
          // Carried to the ANCHORED indicator too: the same signal must read the same
          // whether it renders under the thread or on the bubble it belongs to.
          progressSummary: turnActivity?.progressSummary ?? null,
        }
      : null;
  useFocusMessage(chatId, focusMessageId);
  return (
    <GatewayDegradedContext.Provider value={gatewayDegraded}>
    <TurnActivityAnchorContext.Provider value={anchoredActivity}>
    <BookmarksProvider chatId={chatId} focusMessageId={focusMessageId}>
    <AgentRequestsProvider chatId={chatId}>
    <ThreadPrimitive.Root className="oc-thread">
      <ChatHeader chatId={chatId} />
      <ThreadAnnouncer chatId={chatId} />
      {initialLoading ? <ChatLoadingSkeleton /> : null}
      <ThreadLanding
        chatId={chatId}
        ready={!initialLoading}
        focusMessageId={focusMessageId}
      />
      <ThreadPrimitive.Viewport
        className="oc-thread__viewport"
        style={initialLoading ? { display: "none" } : undefined}
      >
        <ThreadPrimitive.Empty>
          <ThreadEmptyState />
        </ThreadPrimitive.Empty>
        <ThreadPrimitive.Messages components={THREAD_MESSAGE_COMPONENTS} />
        {showTurnActivity && anchoredActivity === null ? (
          <TurnActivityIndicator
            quiet={quietActivity}
            running={runningLive}
            // A DETACHED background task gets no clock: the reply is settled and
            // the number would be the task's age, reading as "your answer has
            // been in progress for 47 hours" (prod 2026-08-08). The label and
            // the progress line still say work is happening.
            since={visibleWorkingSince}
            progress={turnActivity?.progressSummary ?? null}
          />
        ) : null}
      </ThreadPrimitive.Viewport>
      <BookmarkNavRail />
      {/* Auto-hides (returns null) when the viewport is at the bottom; also
          suppressed on an empty thread (nothing to scroll to). Anchored to a
          zero-height row ABOVE the bottom block so it floats over the REAL
          composer top whatever its height — a fixed offset overlapped the
          composer once attachment chips grew it (user report). */}
      <div className="oc-scrolldown-anchor">
        <ThreadPrimitive.If empty={false}>
          <ThreadPrimitive.ScrollToBottom className="oc-scrolldown">
            <IconArrowDown />
            <span>{m.chat_latest_messages()}</span>
          </ThreadPrimitive.ScrollToBottom>
        </ThreadPrimitive.If>
      </div>
      {/* WHICH notice, decided by a pure function (chatBanner.ts) so the priority
          between the four is asserted by a test instead of being the shape of a
          ternary chain. */}
      {bannerKind === "read_only" ? (
        <ChatReadOnlyBanner
          reason={agentInfo?.readOnlyReason ?? null}
          guest={viewerIsGuest}
        />
      ) : bannerKind === "unavailable" ? (
        <BridgeUnavailableBanner
          reason={unavailable?.reason ?? null}
          canSwitchAgent={agentSwitchOffered}
        />
      ) : bannerKind === "degraded" ? (
        <GatewayDegradedBanner />
      ) : bannerKind === "beyond_validated" ? (
        <GatewayBeyondValidatedBanner version={beyondVersion} />
      ) : null}
      {/* Codex-style queue dock: the mid-turn messages parked in the outbox,
          as editable/cancellable cards right above the composer (renders null
          when nothing is queued). */}
      <QueuedDock />
      {/* What the agent is WAITING on — a question, an approval, a credential —
          answerable here even when the asking bubble has scrolled out of view.
          In normal flow (not floating): it must never cover the thread. */}
      <AgentRequestDock />
      <Composer
        chatId={chatId}
        chatTitle={chatTitleForDock}
        showTools={showTools}
        onToggleTools={onToggleTools}
        unavailable={unavailable !== null || readOnly}
        agentGate={agentGate}
        onTalkCallActiveChange={setTalkCallActive}
        // A call the SERVER sees that this tab does not own (a reload, a second tab):
        // the voice pill then offers to END it, so the freeze it explains is also
        // clearable. Null once this tab owns the call — its own hangup path runs.
        serverCallSessionId={
          talkCallActive ? null : (serverCall?.sessionId ?? null)
        }
        subAgentBusy={subAgentBusy}
      />
    </ThreadPrimitive.Root>
    </AgentRequestsProvider>
    </BookmarksProvider>
    </TurnActivityAnchorContext.Provider>
    </GatewayDegradedContext.Provider>
  );
}

// Thread-level activity chip: a settled reply whose TURN is still working
// (sub-agent running, or its result being composed into the follow-up
// delivery). Same visual language as the in-bubble thinking dots; shown in
// BOTH the clean and the analysis views. Carries the elapsed clock for the
// delegated treatment (prod report 2026-07-22: a bubble WITH text + a running
// sub-agent had no timer — TurnClock only covers streaming and settled-EMPTY
// delegated turns). `since` is a SERVER timestamp: anchored locally on first
// observation (the turnClockView pattern), never live-subtracted (skew).
function TurnActivityIndicator({
  running,
  since = null,
  anchored = false,
  progress = null,
  quiet = false,
}: {
  /** Projection `on`: a static mark instead of the bouncing dots. */
  quiet?: boolean;
  running: boolean;
  since?: number | null;
  anchored?: boolean;
  /** What the running work says it is doing, when it publishes it
   *  (`TaskSummary.progressSummary`). REPLACES the generic label rather than sitting
   *  under it: a user watching a long job wants to know where it is, and "un sous-agent
   *  travaille" plus a real progress line is the same sentence twice.
   *
   *  It is the AGENT'S OWN PROSE — everything else on this surface is a count or a
   *  translated string. Capped at the source (600 chars, the same cap the terminal
   *  summary uses) and rendered as text, never markup. */
  progress?: string | null;
}) {
  const anchor = useRef<{
    key: number;
    baselineMs: number;
    firstLocalMs: number;
  } | null>(null);
  if (since !== null && anchor.current?.key !== since) {
    const now = Date.now();
    anchor.current = {
      key: since,
      baselineMs: turnBaselineMs(since, now),
      firstLocalMs: now,
    };
  }
  const [, setTick] = useState(0);
  useEffect(() => {
    if (since === null) return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [since]);
  // ONE DURATION ON SCREEN, and it is the GLOBAL one. Anchored under the working
  // turn, the block already carries `TurnClock` at its top, counting the whole
  // treatment; this row's own clock counts only the CHILD currently running, and
  // the two side by side read as a contradiction — the reader sees "9 min" above
  // and "2 min 44 s" below and cannot tell which is the answer to "how long has
  // this been going". At the bottom of the thread, with no block to head, there
  // is no top clock and this one is the only one: it stays.
  const clock =
    !anchored && since !== null && anchor.current !== null && anchor.current.key === since
      ? turnClockLabel(
          turnElapsedMs(
            anchor.current.baselineMs,
            anchor.current.firstLocalMs,
            Date.now(),
          ),
        )
      : null;
  return (
    <div
      className={`oc-turn-activity${anchored ? " oc-turn-activity--anchored" : ""}`}
    >
      {quiet ? (
        <Clock size={13} className="oc-turn-activity__mark" aria-hidden />
      ) : (
        <span className="oc-dots" aria-hidden>
          <span />
          <span />
          <span />
        </span>
      )}
      {/* The LIVE region is the LABEL alone (codex P2, a11y): the ticking
          clock must not live inside role="status" — its every-second update
          would make screen readers re-announce the whole status. role="timer"
          is implicitly aria-live=off, so the clock stays readable on demand
          without chattering. */}
      {/* The live region announces the STATE, not the narration: `progress` refreshes
          on every probe (~30s) and putting it here would make a screen reader re-read
          the whole status each time — the same reasoning that keeps the ticking clock
          out of it. The translated label stays the announced text in every locale, so
          no language ends up with a French-only indicator. */}
      <span role="status" className={progress !== null ? "oc-sr-only" : undefined}>
        {running ? m.turn_subagent_working() : m.turn_result_incoming()}
      </span>
      {progress !== null ? (
        <span className="oc-turn-activity__progress" title={progress}>
          {progress}
        </span>
      ) : null}
      {clock !== null ? (
        <span className="oc-turn-activity__clock" role="timer">
          {clock}
        </span>
      ) : null}
    </div>
  );
}

// GATEWAY-OUTAGE notice (warning, NON-blocking): this chat's routed gateway is not
// responding while the bridge itself is up. The composer stays usable (one gateway
// must never lock everyone out — the failDispatch bubble backstops a failed send);
// the banner just makes the outage visible instead of leaving spinners lying.
/**
 * The gateway is NEWER than any version we have benched (W10 / G7).
 *
 * Not an error and not a failure: the capability set is frozen at the last validated
 * profile, so every control on screen is one we have actually exercised. What the
 * reader is being told is that their gateway has moved past our validation, so an
 * oddity is worth reporting rather than living with.
 *
 * PERMANENT, not dismissible (decided): the condition persists until somebody runs the
 * bench on that version, and a dismissed banner would hide exactly the state an
 * operator needs to see. It disappears on its own the moment the version is validated
 * and `maxValidated` moves — which is the action it is asking for.
 */
function GatewayBeyondValidatedBanner({ version }: { version: string | null }) {
  return (
    <div className="oc-chat-banner oc-chat-banner--warn" role="status">
      <CircleAlert size={16} aria-hidden />
      <span>
        {version === null
          ? m.chat_beyond_validated_banner_unknown()
          : m.chat_beyond_validated_banner({ version })}
      </span>
    </div>
  );
}

function GatewayDegradedBanner() {
  return (
    <div className="oc-chat-banner oc-chat-banner--warn" role="status">
      <CircleAlert size={16} aria-hidden />
      <span>{m.chat_degraded_banner()}</span>
    </div>
  );
}

// Standardized, user-facing "chat unavailable" notice shown above a greyed-out
// composer. Generic on purpose (the technical reason is admin-only, in Settings →
// Health / Traces); the user just needs to know not to type and to retry.
function BridgeUnavailableBanner({
  reason,
  canSwitchAgent,
}: {
  reason: string | null;
  /** The agent selector is open to this reader. Decides whether the copy may point
   *  at it: telling someone to pick another agent when the control is closed (a
   *  single-agent user, or an announce-only thread) is advice they cannot follow. */
  canSwitchAgent: boolean;
}) {
  // A per-INSTANCE outage (the chat's gateway is unreachable while the bridge
  // and other instances are up) gets its own copy — the user should know it is
  // THIS agent's gateway, not the whole app.
  const label =
    reason === "instance_unreachable"
      ? canSwitchAgent
        ? m.chat_instance_unreachable_banner_switchable()
        : m.chat_instance_unreachable_banner()
      : m.chat_unavailable_banner();
  return (
    <div className="oc-chat-banner oc-chat-banner--error" role="status">
      <CircleAlert size={16} aria-hidden />
      <span>{label}</span>
    </div>
  );
}

// READ-ONLY notice: the chat is bound to an agent the user is no longer entitled
// to (an admin narrowed their agent set). Unlike the bridge banner, the reason IS
// actionable by the user (start a new chat with an available agent), so it is
// stated plainly.
/**
 * Why the reader cannot send, said for WHO they are. A guest does not own the
 * conversation: telling them to "start a new chat" sends them away from the one
 * they were invited into, and a viewer's lock has nothing to do with agents.
 */
function ChatReadOnlyBanner({
  reason,
  guest,
}: {
  reason: "viewer" | "agent" | null;
  guest: boolean;
}) {
  const text =
    reason === "viewer"
      ? m.chat_readonly_viewer_banner()
      : guest
        ? m.chat_readonly_guest_banner()
        : m.chat_readonly_banner();
  return (
    <div
      className={`oc-chat-banner ${reason === "viewer" ? "oc-chat-banner--info" : "oc-chat-banner--error"}`}
      role="status"
    >
      <Lock size={16} aria-hidden />
      <span>{text}</span>
    </div>
  );
}

// Screen-reader announcement of turn COMPLETION (CHAT_UX_DESIGN a11y). The
// RunStatus chip (role="status") announces the thinking/error labels but goes to null
// on complete — so without this a SR user hears the start then SILENCE. This is a
// PERSISTENT, initially-EMPTY aria-live region (mounting it WITH text suppresses
// the announcement on many SRs); it is populated with a SHORT CUE once per
// completed assistant turn (NOT the full answer — a polite region would read it
// all; the answer stays in the transcript for normal navigation).
function ThreadAnnouncer({ chatId }: { chatId: ConvexId<"chats"> }) {
  // Reuses the runtime's owner-scoped query (Convex dedupes identical args).
  const messages = useQuery(api.messages.listByChat, {
    chatId: chatId as Id<"chats">,
  }) as ConvexMessageView[] | undefined;
  const [announcement, setAnnouncement] = useState("");
  const lastAnnouncedId = useRef<string | null>(null);

  // Reset the baseline when switching chats (the component is reused, not
  // remounted), so a prior chat's last turn never re-announces in the new one.
  useEffect(() => {
    lastAnnouncedId.current = null;
    setAnnouncement("");
  }, [chatId]);

  useEffect(() => {
    if (!messages) return;
    let latest: ConvexMessageView | undefined;
    for (const m of messages) if (m.role === "assistant") latest = m;
    if (!latest || latest.status !== "complete") return;
    if (lastAnnouncedId.current === null) {
      // First settled assistant turn after load/switch: adopt as baseline
      // WITHOUT announcing (it is history, not a just-arrived reply).
      lastAnnouncedId.current = latest._id;
      return;
    }
    if (lastAnnouncedId.current !== latest._id) {
      lastAnnouncedId.current = latest._id;
      // Toggle a trailing space so the textContent actually CHANGES even for a
      // second identical cue (a polite region only announces on content change).
      setAnnouncement((prev) =>
        prev === m.chat_announce_reply()
          ? `${m.chat_announce_reply()} `
          : m.chat_announce_reply(),
      );
    }
  }, [messages]);

  return (
    <div aria-live="polite" aria-atomic="true" className="oc-sr-only">
      {announcement}
    </div>
  );
}

// Empty-state (CHAT_UX_DESIGN Part 3): capability transparency + a few
// suggested prompts for the "vague prompt" conversation type. Each suggestion
// Minimal welcome — a calm avatar + prompt, NO suggestion cards (per product
// feedback: a new chat should not push canned suggestions).
function ThreadEmptyState() {
  return (
    <div className="oc-emptystate">
      <BrandAvatar className="oc-emptystate__avatar" />
      <h2 className="oc-emptystate__title">{m.chat_empty_help()}</h2>
    </div>
  );
}

// Chat-header "spotted strip" (CHAT_UX_DESIGN.md Part 3): surfaces the OpenClaw
// session knobs as FEATURES — current model, reasoning (thinking) level with its
// inheritance hint, and the always-visible context-usage meter. Data comes from
// the gateway's self-describing `sessions.describe` (mirrored to Convex by the
// bridge), so a new model / thinking level surfaces with no frontend change.
// Read-only here; the write-back ("Advanced ▾") is a later increment. Renders
// nothing until session meta exists, so it never flashes an empty bar.
// Context-window usage meter. The SAME control sits inline in the chat header AND
// inside the "Advanced" popover, so the usage stays reachable when a narrow workspace
// compacts the header (the popover is portalled out of the @container, so it keeps
// the full detail there). Renders nothing when usage is unknown.
// Subscription-usage gauge (the routed instance's most constrained provider
// rate-limit window, captured by the bridge poll). Same meter language as the
// context meter; gated by the showUsage pref at the CALL site. Renders nothing
// until a snapshot exists (bench/idle gateways have none).
function UsageBadge({
  chatId,
  viewerRole,
}: {
  chatId: ConvexId<"chats">;
  viewerRole?: "owner" | "participant";
}) {
  // MULTI-AGENT per-turn: follow the composer's ACTIVE target — the quota shown
  // is the one the NEXT send will consume (codex P2): its first mentioned agent,
  // else the primary. Server-side the override is per-option AUTHENTICATED
  // (resolveTargetForTurn).
  const routing = useChatRouting();
  const nextTarget = routing?.nextTarget ?? null;
  // OWNER-ONLY: the subscription quota belongs to the chat's owner, and the query
  // refuses anyone else. Asking as a participant would throw on first render.
  const data = useQuery(
    api.agents.usageForChat,
    viewerRole === "participant"
      ? "skip"
      : {
          chatId: chatId as Id<"chats">,
          ...(nextTarget
            ? {
                routedAgent: {
                  instanceName: nextTarget.instanceName,
                  agentId: nextTarget.agentId,
                },
              }
            : {}),
        },
  ) as { usage: ProviderUsageView[]; updatedAt: number } | null | undefined;
  const view = usageBadgeView(data?.usage ?? null, Date.now());
  if (!view) return null;
  const detail = view.windows
    .map(
      (w) =>
        `${w.provider} ${w.label}: ${w.percentLeft}%` +
        (w.resetText ? ` ⏱${w.resetText}` : ""),
    )
    .join(" · ");
  return (
    <span
      className={`oc-meter ${view.level}`}
      title={m.chat_usage_tooltip({ detail })}
    >
      <span className="oc-meter__track">
        {/* Fill = REMAINING credit (ChatGPT's own reading), matching the
            "{pct}% left" label — filling with usage while labeling remaining
            made users read the bar as the opposite number. */}
        <span
          className="oc-meter__fill"
          style={{ width: `${view.percentLeft}%` }}
        />
      </span>
      <span className="oc-meter__label">
        {m.chat_usage_label({ pct: view.percentLeft })}
      </span>
    </span>
  );
}

function ContextMeter({
  sm,
  detail = true,
}: {
  sm: SessionMetaView;
  // detail: show the "· used/total" suffix (dropped inline when the header is tight;
  // the Advanced popover always passes detail).
  detail?: boolean;
}) {
  // effectiveContextUsed: the gateway's own prompt estimate when it exists, else
  // a counter — and NULL whenever nothing is trustworthy (stale flag, or a value
  // larger than the window, which is a cumulative total rather than a fill).
  // Rendering NOTHING is deliberate: a user cannot self-regulate with a false
  // instrument, and a wrong percentage is worse than an absent one.
  const used = effectiveContextUsed(sm);
  const source = contextSource(sm);
  // The DENOMINATOR is the gateway's usable prompt budget when it reports one,
  // not the raw window: they differ by the output reserve, and that difference is
  // what let an over-budget prompt read as a comfortable fill (see sessionKnobs).
  const windowTokens = effectiveContextWindow(sm);
  const pct =
    used != null && windowTokens
      ? Math.round((used / windowTokens) * 100)
      : null;
  // UNKNOWN is a state, not an absence (codex P2): when the gateway gives us no
  // trustworthy measure, say so instead of vanishing — a reader must be able to
  // tell "we do not know" from "there is nothing to know". Only when the session
  // is otherwise real (a window is known); with no meta at all there is nothing
  // to explain.
  if (pct == null || used == null) {
    if (!windowTokens) return null;
    return (
      <span
        className="oc-meter is-unknown"
        title={m.chat_context_unknown()}
        role="status"
      >
        <span className="oc-meter__label">{"—"}</span>
      </span>
    );
  }
  // Calm → escalating usage colors (universal meter language, theme-stable).
  const level = pct >= 90 ? "is-critical" : pct >= 75 ? "is-warn" : "is-ok";
  // The GATEWAY's own reading of this same window, when it disagrees with ours. Two
  // instruments measure it and Atrium now records both; a disagreement is a finding, and a
  // finding nobody can see is not one.
  const divergence = contextPercentDivergence(sm);
  return (
    <span
      className={`oc-meter ${level}`}
      title={`${m.chat_context_used({
        pct,
        used: formatTokens(used),
        total: formatTokens(windowTokens as number),
      })}\n${
        source === "budget_estimate"
          ? m.chat_context_source_estimate()
          : m.chat_context_source_usage()
      }${
        // Silent when the two agree, so the line appears exactly when it means something.
        divergence
          ? `\n${m.chat_context_divergence({
              gateway: divergence.gateway,
              delta: divergence.delta,
            })}`
          : ""
      }`}
    >
      <span className="oc-meter__track">
        <span
          className="oc-meter__fill"
          style={{ width: `${Math.min(pct, 100)}%` }}
        />
      </span>
      <span className="oc-meter__label">
        {pct}%
        {detail ? (
          <span className="oc-meter__detail">
            {" · "}
            {formatTokens(used)}/
            {formatTokens(windowTokens as number)}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function ChatHeader({ chatId }: { chatId: ConvexId<"chats"> }) {
  // ConvexId<"chats"> is our structural string-id type; the generated arg
  // validator wants the branded Id (same cast the runtime uses for listByChat).
  const meta = useQuery(api.messages.getSessionMeta, {
    chatId: chatId as Id<"chats">,
  });
  // Folder breadcrumb over the title (clickable path to the folder pages).
  // listProjects is the sidebar's own subscription — Convex dedupes it, so
  // this costs nothing new. Live: a folder rename/move updates the crumb.
  const navigate = useNavigate();
  const projects = useQuery(api.projects.listProjects, {}) as
    | { _id: string; name: string; parentId: string | null; sortKey: number }[]
    | undefined;
  const crumbs = useMemo(() => {
    const pid = (meta?.projectId ?? null) as string | null;
    if (pid === null || projects === undefined) return [];
    return pathOf(projects, pid);
  }, [meta?.projectId, projects]);
  const sm = (meta?.sessionMeta ?? null) as SessionMetaView | null;
  const settings = (meta?.sessionSettings ?? null) as SessionSettingsView;
  // The agent identity is NO LONGER a header chip: the composer's per-turn agent
  // selector now carries (and disambiguates) the agent + instance, so a header chip
  // would be redundant. The header keeps the technical chips (model / thinking /
  // context meter) + title + actions.
  // "Outils" = the technical/analysis layer. When OFF (clean view) the header
  // also sheds its TECHNICAL chips (model, reasoning, token meter) so the eye is
  // not pulled toward non-vital diagnostics — only IDENTITY (title) and ACTIONS
  // (export, advanced) remain. model/reasoning stay reachable in Advanced.
  const ui = useUiPrefs();
  const agentRequests = useAgentRequests();
  // "All session settings" Sheet, opened from the popover's footer.
  const [panelOpen, setPanelOpen] = useState(false);
  // Render the strip when there is EITHER session meta OR a multi-agent chip to
  // show (a returning chat with no meta yet must still name its agent).
  // CONTENT-AWARE responsiveness (not fixed px breakpoints): the chips' widths vary
  // by LOCALE (e.g. German "Nachdenken"/"Erweitert" are far wider than French) and
  // font, so a fixed breakpoint would clip one language while wasting space in
  // another. We MEASURE instead: a hidden ghost renders the meta at its full natural
  // width; a ResizeObserver on the (mode-INDEPENDENT) header compares the space left
  // for the chips — header width minus the title's claim — against that ghost. When
  // it doesn't fit we go COMPACT: model/reasoning collapse into the "Advanced"
  // popover (their home), the buttons iconify, the meter sheds its detail. Observing
  // the header (whose width is workspace-driven, NOT changed by the mode) avoids the
  // classic feedback loop a flex-collapsing target would create.
  const headRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);

  // WHO MAY ACT on the session — every reader sees it, guests included, and whatever
  // the "Outils" toggle. (The permission MODE is not a header chip any more: the
  // composer's execution-permissions button carries it, and lets the owner change it.)
  const visibilityChip = visibilityChipView(sm);

  // BINARY, intent-based provenance (CONF amendment A1): inherited = no
  // thinkingLevel key in sessionSettings. The old value-equality heuristic
  // (level === default) was wrong when overriding TO the default's value.
  const inherited = !isOverridden(settings, "thinkingLevel");

  // The full meta (agent + model + reasoning + meter + actions). `compact` collapses
  // the technical chips; `ghost` swaps the interactive triggers for width-accurate,
  // non-focusable stand-ins (so the measurer mounts no second popover).
  const renderMeta = (isCompact: boolean, ghost: boolean) => (
    <>
      {ui.showTools && !isCompact && sm?.model ? (
        <span
          className="oc-chip oc-chip--info"
          title={
            sm.modelProvider
              ? m.chat_model_with_provider({ provider: sm.modelProvider })
              : m.chat_model()
          }
        >
          <IconCpu />
          <span className="oc-chip__label">{sm.model}</span>
        </span>
      ) : null}
      {ui.showTools && !isCompact && sm?.thinkingLevel ? (
        <span
          className="oc-chip oc-chip--info"
          title={
            inherited
              ? m.chat_thinking_inherited_title()
              : m.chat_thinking_specific_title()
          }
        >
          <IconBrain />
          <span className="oc-chip__label">
            {m.chat_thinking_label()}&nbsp;: {capitalize(sm.thinkingLevel)}
          </span>
          {inherited ? (
            <span className="oc-chip__hint">{m.chat_thinking_inherited_hint()}</span>
          ) : null}
        </span>
      ) : null}
      {visibilityChip ? (
        <span className="oc-chip oc-chip--info" title={visibilityChip.title}>
          <Lock size={13} aria-hidden />
          {isCompact ? (
            <span className="sr-only">{visibilityChip.label}</span>
          ) : (
            <span className="oc-chip__label">{visibilityChip.label}</span>
          )}
        </span>
      ) : null}
      {ui.showTools && sm ? <ContextMeter sm={sm} detail={!isCompact} /> : null}
      {/* Usage gauge FALLBACK: it lives in the Advanced popover, but that menu
          only renders once the session meta exists — a fresh chat (before the
          first sessions.describe) must not lose its quota alert, so render it
          inline for that transient window only (codex P2). */}
      {ui.showUsage && !sm ? (
        <UsageBadge chatId={chatId} viewerRole={meta?.viewerRole} />
      ) : null}
      <AgentRequestsHeaderButton compact={isCompact} ghost={ghost} />
      <ExportMenu
        chatId={chatId}
        title={meta?.title ?? null}
        compact={isCompact}
        ghost={ghost}
      />
      {/* The session's knobs (model, reasoning, reset, compaction, summary) act on
          the owner's gateway session and are owner-only server-side: a guest is
          not offered them at all, nor the full panel behind them. */}
      {/* Offered before the first describe too (sm null): the reasoning-display choice
          needs no gateway fact; the usage gauge then stays inline (above). */}
      {meta?.viewerRole === "owner" ? (
        <SessionKnobsMenu
          chatId={chatId}
          viewerRole={meta?.viewerRole}
          sm={sm}
          settings={settings}
          onOpenPanel={() => setPanelOpen(true)}
          compact={isCompact}
          ghost={ghost}
          showUsage={ui.showUsage && sm !== null}
        />
      ) : null}
    </>
  );

  // Re-measure when anything that changes a measured width changes: the localized
  // labels, the model/reasoning/title strings, the tools toggle. (The agent chip
  // moved to the composer selector, so it no longer factors into the header width.)
  const measureKey = [
    m.chat_export(),
    // The requests entry appears with the first request and grows a count badge.
    agentRequests === null
      ? ""
      : `${agentRequests.rows.length > 0 ? 1 : 0}:${agentRequests.waiting.length}`,
    m.chat_advanced(),
    meta?.viewerRole ?? "",
    sm?.model ?? "",
    sm?.thinkingLevel ?? "",
    visibilityChip?.label ?? "",
    meta?.title ?? "",
    // The breadcrumb widens the title block — its text must retrigger the
    // measurement (the title claim stays capped at HEADER_TITLE_CAP either way).
    crumbs.map((c) => c.name).join("/"),
    ui.showTools ? "1" : "0",
  ].join("|");
  // The title's claim is its NATURAL width: each line of the title block (crumbs,
  // title) ellipsizes its own overflow, so it is read line by line — the block's
  // own scrollWidth is the already-squeezed width (chatHeaderFit.ts).
  const compact =
    useFitLevel(
      () => {
        const head = headRef.current;
        const title = titleRef.current;
        if (!head || !title) return null;
        return headerFitInput({
          headWidth: head.clientWidth,
          titleBlock: title,
          metaWidth: ghostRef.current?.offsetWidth ?? 0,
        });
      },
      // ALSO the ghost: its width changes when ASYNC content lands (the usage
      // gauge's snapshot, late i18n, a model chip) without the header resizing —
      // measuring only the header would keep a stale compact state and let the
      // chips overflow (codex P2).
      () => [headRef.current, ghostRef.current],
      [measureKey],
    ) > 0;

  return (
    <header className="oc-chathead" ref={headRef}>
      <div className="oc-chathead__titlebox" ref={titleRef}>
        {crumbs.length > 0 ? (
          // Clickable folder path ("Client ACME › Devis") — each segment opens
          // its folder page. Width-capped by the title block (ellipsis), and
          // part of the measureKey above so it never desyncs the compact mode.
          <nav
            className="oc-chathead__crumbs"
            aria-label={m.chat_breadcrumb_aria()}
          >
            {crumbs.map((c, i) => (
              <span key={c._id} className="oc-chathead__crumb">
                {i > 0 ? (
                  <span className="oc-chathead__crumbsep" aria-hidden>
                    ›
                  </span>
                ) : null}
                <button
                  type="button"
                  className="oc-chathead__crumblink"
                  onClick={() =>
                    void navigate({
                      to: "/project/$projectId",
                      params: { projectId: c._id },
                    })
                  }
                >
                  {c.name}
                </button>
              </span>
            ))}
          </nav>
        ) : null}
        <div className="oc-chathead__title" title={meta?.title ?? undefined}>
          {meta?.title || m.chat_conversation_fallback()}
        </div>
      </div>
      <div className="oc-chathead__meta">{renderMeta(compact, false)}</div>
      {/* Hidden measurer: the meta at FULL natural width, mode-independent. */}
      <div className="oc-chathead-ghost" aria-hidden ref={ghostRef}>
        {renderMeta(false, true)}
      </div>
      {meta?.viewerRole === "owner" ? (
        <SessionPanel chatId={chatId} open={panelOpen} onOpenChange={setPanelOpen} />
      ) : null}
    </header>
  );
}

// Trigger a client-side file download from in-memory text (no server round-trip
// beyond the owner-scoped query that produced it).
function downloadText(content: string, filename: string, mime: string): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Export the current transcript as Markdown or JSON. Reads the owner-scoped
// `listByChat` query imperatively on click (bounded to the 200-message window);
// when that cap is hit the serialized file carries an EXPLICIT truncation marker
// (a silent drop of older turns would betray "the transcript"). Serialization is
// the pure, unit-tested `transcriptTo*`. PHI: never logged — this is a
// user-initiated download of the user's OWN data.
function ExportMenu({
  chatId,
  title,
  compact = false,
  ghost = false,
}: {
  chatId: ConvexId<"chats">;
  title: string | null;
  // compact: icon-only (the label/chevron collapse when the header is tight).
  compact?: boolean;
  // ghost: a non-interactive, width-accurate stand-in for the responsive measurer.
  ghost?: boolean;
}) {
  const convex = useConvex();

  async function run(format: "md" | "json"): Promise<void> {
    // listByChat now carries only the persisted text; a turn still streaming has
    // its live tokens in the companion getStreamingText. Overlay it so exporting
    // MID-STREAM captures exactly what the user sees in the thread (not an empty body).
    const [rows, liveRows] = await Promise.all([
      convex.query(api.messages.listByChat, {
        chatId: chatId as Id<"chats">,
      }) as Promise<ConvexMessageView[]>,
      convex.query(api.messages.getStreamingText, {
        chatId: chatId as Id<"chats">,
      }) as Promise<{ messageId: string; text: string }[]>,
    ]);
    const liveByMsg = new Map(liveRows.map((r) => [r.messageId, r.text]));
    const messages: ExportMessage[] = rows.map((m) => ({
      role: m.role,
      // A queue-mode bubble's answer is its lead, its rows and its own text — its view's `text`
      // is a copy that may be cut or miss a row (codex 0.106.0 pass 35): the live text laid over
      // it, then the whole answer as the thread shows it.
      text: exportTextOf(m, m.status === "streaming" ? liveByMsg.get(m._id as string) : undefined),
      createdAt: m.updatedAt ?? m._creationTime,
      ...(m.quotedRefs !== undefined && m.quotedRefs.length > 0
        ? { quotedExcerpts: m.quotedRefs.map((q) => q.excerpt) }
        : {}),
      parts: m.parts.map((p) => ({
        kind: p.kind,
        filename: "filename" in p ? p.filename : undefined,
        name: "name" in p ? p.name : undefined,
      })),
    }));
    // The server's own flag: a full window, or one its read budget stopped.
    const truncated = windowIsTruncated(rows);
    const opts = { title: title ?? undefined, truncated, exportedAt: Date.now() };
    const stem = exportFilename(title);
    if (format === "md") {
      downloadText(transcriptToMarkdown(messages, opts), `${stem}.md`, "text/markdown");
    } else {
      downloadText(transcriptToJson(messages, opts), `${stem}.json`, "application/json");
    }
  }

  // Trigger content shared by the real button AND the ghost stand-in, so their
  // widths can never drift (the measurer stays accurate).
  const inner = (
    <>
      <Download size={13} aria-hidden />
      {!compact ? (
        <>
          <span className="oc-chip__label">{m.chat_export()}</span>
          <ChevronDown size={13} className="oc-chip__chev" aria-hidden />
        </>
      ) : null}
    </>
  );
  if (ghost) return <span className="oc-chip oc-chip--btn">{inner}</span>;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="oc-chip oc-chip--btn" title={m.chat_export_conversation()}>
          {inner}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuLabel>{m.chat_export()}</DropdownMenuLabel>
        <DropdownMenuItem onClick={() => void run("md")}>{m.chat_export_markdown()}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => void run("json")}>{m.chat_export_json()}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// "Advanced" write-back popover (CONF-4a): the daily session knobs (model,
// reasoning, speed) rendered by the SAME SessionKnobsGroup the session panel
// mounts (amendment A11: one implementation). A real Popover (not a menu): the
// segmented controls are adjusted repeatedly without the surface closing. The
// applied value is pushed IMMEDIATELY by the bridge (sessions.patch) and the
// live `sessionMeta` refreshes, so the controls reflect the gateway's real
// state, never an optimistic guess. ↺ per row = explicit gateway unset (A2,
// bench-lifted) — never a patch-to-default-value fake override. `verboseLevel`
// is intentionally NOT exposed (pinned by the bridge; read-only row in the
// session panel). Footer opens the all-session-settings Sheet — the
// 2nd and LAST disclosure level.
function SessionKnobsMenu({
  chatId,
  viewerRole,
  sm,
  settings,
  onOpenPanel,
  compact = false,
  ghost = false,
  showUsage = false,
}: {
  chatId: ConvexId<"chats">;
  /** The viewer's standing in this chat — the quota badge is the OWNER's. */
  viewerRole?: "owner" | "participant";
  /** Null before the first describe: no context meter, the knobs Atrium owns only. */
  sm: SessionMetaView | null;
  settings: SessionSettingsView;
  onOpenPanel: () => void;
  /** User pref: surface the provider-subscription gauge (in this popover —
   *  deliberately NOT in the toolbar, where it read as chat-level info). */
  showUsage?: boolean;
  // compact: icon-only trigger; ghost: width-accurate non-interactive stand-in.
  compact?: boolean;
  ghost?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Where the next message goes — the permissions section is scoped to it.
  const knobsRouting = useChatRouting();
  // Trigger content shared by the real button AND the ghost stand-in (no width drift).
  const inner = (
    <>
      <SlidersHorizontal size={13} aria-hidden />
      {!compact ? (
        <>
          <span className="oc-chip__label">{m.chat_advanced()}</span>
          <ChevronDown size={13} className="oc-chip__chev" aria-hidden />
        </>
      ) : null}
    </>
  );
  if (ghost) return <span className="oc-chip oc-chip--btn">{inner}</span>;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="oc-chip oc-chip--btn" title={m.chat_advanced_settings_title()}>
          {inner}
        </button>
      </PopoverTrigger>
      {/* w-80/p-2 go through tw-merge (they MUST beat the component's w-72/p-4;
          relying on stylesheet cascade order against utilities is not safe). */}
      <PopoverContent align="end" className="oc-spanel-pop w-80 p-2">
        {/* Read-only context-window usage. Lives here too so it stays reachable —
            with its full detail + on touch (no hover title) — when a narrow header
            compacts the inline meter. Model/reasoning are the knobs below. */}
        {/* Gated on the WINDOW alone: when the counters are invalidated
            (`totalTokensFresh: false`) the meter renders its explicit unknown
            state, and this is the only surface that explains it on touch or on a
            compacted header — where the inline meter's `title` never shows. */}
        {sm !== null && effectiveContextWindow(sm) ? (
          <div className="oc-spanel-pop__usage">
            <span className="oc-spanel-pop__usage-label">
              {m.chat_context_label()}
            </span>
            <ContextMeter sm={sm} />
          </div>
        ) : null}
        {showUsage ? (
          <div className="oc-spanel-pop__usage">
            <span className="oc-spanel-pop__usage-label">
              {m.chat_usage_section_label()}
            </span>
            <UsageBadge chatId={chatId} viewerRole={viewerRole} />
          </div>
        ) : null}
        <SessionKnobsGroup chatId={chatId} sm={sm} settings={settings} />
        {/* The conversation's execution permissions — the same choice as the
            composer's button (one implementation, PermissionModePicker.tsx). */}
        <PermissionModeSection
          chatId={chatId}
          routedAgent={
            knobsRouting?.nextTarget
              ? {
                  instanceName: knobsRouting.nextTarget.instanceName,
                  agentId: knobsRouting.nextTarget.agentId,
                }
              : null
          }
          multiAgent={
            knobsRouting?.perTurnRouting === true ||
            (knobsRouting?.roomAgents?.length ?? 0) > 0
          }
        />
        <button
          type="button"
          className="oc-spanel-pop__all"
          onClick={() => {
            setOpen(false);
            onOpenPanel();
          }}
        >
          <SlidersHorizontal size={13} aria-hidden />
          {m.conf_all_settings()}
          <ChevronRight size={13} aria-hidden />
        </button>
      </PopoverContent>
    </Popover>
  );
}

// Inline Lucide-style icons (no emoji, no extra dep). 16px, currentColor.
function IconCpu() {
  return (
    <svg
      className="oc-chip__icon"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
    </svg>
  );
}

function IconBrain() {
  return (
    <svg
      className="oc-chip__icon"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M12 5a3 3 0 1 0-5.997.142 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z" />
      <path d="M12 5a3 3 0 1 1 5.997.142 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z" />
    </svg>
  );
}

// Shared 16px inline-SVG icon (Lucide geometry, currentColor) for the buttons.
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {children}
    </svg>
  );
}

function IconArrowDown() {
  return (
    <Icon>
      <path d="M12 5v14M19 12l-7 7-7-7" />
    </Icon>
  );
}

// Copy button that stays USEFUL on errored turns: copies the message text, or
// — when the turn produced no text (a connection-lost / overflow error) — the
// displayed error itself (actionable headline + technical detail). assistant-ui's
// ActionBarPrimitive.Copy silently DISABLES on empty content, which read as a
// dead button on error messages (live report 2026-07-04).
/** BRANCH the conversation from this reply into a NEW chat (ChatGPT's "branch
 *  in a new chat"): the fork carries the same visible history up to here, opens
 *  immediately, and its first send re-grounds the agent via the existing
 *  rehydration — the original conversation continues untouched. */
// Shadcn dropdown-menu look, replicated for assistant-ui's reply menu
// (components/ui/action-bar-more — see the comment inside AssistantMoreMenu).
// Keep in sync with components/ui/dropdown-menu.tsx.
const MSG_MENU_CONTENT_CLS =
  "bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 oc-overlay-layer origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border p-1 shadow-md";
const MSG_MENU_ITEM_CLS =
  "focus:bg-accent focus:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

/** The assistant reply's "more actions" contextual menu (ChatGPT-style ⋯,
 *  LAST in the action row). Header = the message's datetime; items = the
 *  source toggle (moved off the bar) and branching. Branching opens a NAME
 *  dialog, creates the branch and STAYS in the current conversation — the new
 *  row flashes in the sidebar so the eye finds where it landed (no navigation;
 *  the earlier navigate-on-fork crashed the message tree's useMessage lookups
 *  mid-teardown). */
function AssistantMoreMenu({
  sourceShown,
  sourceActive,
  onToggleSource,
  onPickBlock,
  onPickBookmarkBlock,
}: {
  /** Whether the source toggle is offered at all (the showSource UI pref). */
  sourceShown: boolean;
  sourceActive: boolean;
  onToggleSource: () => void;
  /** Opens the list of this reply's blocks to quote one ("Reply to a block…"):
   *  the gutter that does it follows the mouse, so a touch screen never sees it.
   *  Absent when the reply cannot be quoted, or while no bubble it lists is settled
   *  (an earlier bubble of the answer can be, while the last is being written). */
  onPickBlock?: () => void;
  /** The same list, to bookmark one ("Bookmark a block…"), for the same reason.
   *  Absent when the reply cannot be bookmarked by block. */
  onPickBookmarkBlock?: () => void;
}) {
  const messageId = useMessage(
    (msg) => (msg.metadata?.custom as { messageId?: string } | undefined)?.messageId,
  );
  // The message's true moment (fork copies carry their SOURCE time).
  const sentAt = useMessage(
    (msg) => (msg.metadata?.custom as { sentAt?: number } | undefined)?.sentAt,
  );
  const generationMs = useMessage(
    (msg) =>
      (msg.metadata?.custom as { generationMs?: number | null } | undefined)
        ?.generationMs ?? null,
  );
  // A STREAMING reply is not a valid branch point yet (the server refuses it —
  // no stable content); grey the affordance instead of toasting an error.
  const streaming = useMessage(
    (msg) =>
      (msg.metadata?.custom as { status?: string } | undefined)?.status ===
      "streaming",
  );
  const fork = useMutation(api.chatFork.forkChat);
  const ownerView = useContext(OwnerViewContext);
  const prompt = usePrompt();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!messageId) return null;
  const branch = async () => {
    // Name dialog first — cancel aborts the whole branch (nothing created).
    const name = await prompt({
      title: m.chat_branch_action(),
      description: m.chat_branch_dialog_desc(),
      label: m.sidebar_title_field(),
      placeholder: m.chat_branch_name_placeholder(),
      confirmLabel: m.chat_branch_confirm(),
      // Blank confirm = keep the source title (the server-side fallback).
      allowEmpty: true,
    });
    if (name === null) return;
    setBusy(true);
    try {
      const { chatId } = await fork({
        branchMessageId: messageId as Id<"messages">,
        // Blank = keep the source title (server-side default).
        ...(name.trim() ? { title: name.trim() } : {}),
      });
      // Stay HERE; the sidebar row pulse shows where the branch landed (and
      // the toast covers a collapsed sidebar).
      flashSidebarChat(chatId, { expand: true });
      toast.success(m.chat_branch_created());
    } catch (err) {
      toast.error(m.chat_branch_failed(), err);
    } finally {
      setBusy(false);
    }
  };
  // assistant-ui's ActionBarMore (NOT the plain shadcn DropdownMenu): the action bar
  // AUTOHIDES on non-last messages (visible = hovering), and a plain Radix
  // menu steals the pointer/focus on open -> the bar unmounts -> the trigger
  // disappears -> the menu closes itself instantly. This primitive acquires
  // the action bar's interaction LOCK while open, keeping the bar mounted.
  // Classes mirror components/ui/dropdown-menu.tsx for an identical look.
  return (
    <ActionBarMore>
      <ActionBarMoreTrigger
        className="oc-iconbtn"
        title={m.chat_more_actions()}
        aria-label={m.chat_more_actions()}
        disabled={busy}
      >
        <Ellipsis size={15} />
      </ActionBarMoreTrigger>
      <ActionBarMoreContent
        align="end"
        sideOffset={4}
        className={MSG_MENU_CONTENT_CLS}
      >
        {sentAt !== undefined ? (
          <>
            <div className="oc-msgmenu__when px-2 py-1.5 text-sm">
              {formatDateTime(sentAt, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
              {(() => {
                const dur =
                  generationMs !== null
                    ? formatDurationShort(generationMs)
                    : null;
                return dur !== null ? (
                  <span className="oc-msgmenu__duration">
                    <Timer size={12} aria-hidden />
                    {m.chat_reply_duration({ duration: dur })}
                  </span>
                ) : null;
              })()}
            </div>
            <ActionBarMoreSeparator className="bg-border -mx-1 my-1 h-px" />
          </>
        ) : null}
        {sourceShown ? (
          <ActionBarMoreItem
            className={MSG_MENU_ITEM_CLS}
            onSelect={onToggleSource}
          >
            <Code size={14} aria-hidden />
            {sourceActive ? m.chat_show_rendered() : m.chat_show_source()}
          </ActionBarMoreItem>
        ) : null}
        {ownerView ? (
          <ActionBarMoreItem
            className={MSG_MENU_ITEM_CLS}
            disabled={busy || streaming}
            onSelect={() => void branch()}
          >
            <GitBranch size={14} aria-hidden />
            {m.chat_branch_action()}
          </ActionBarMoreItem>
        ) : null}
        {onPickBlock ? (
          <ActionBarMoreItem className={MSG_MENU_ITEM_CLS} onSelect={onPickBlock}>
            <Reply size={14} aria-hidden />
            {m.quote_reply_pick_action()}
          </ActionBarMoreItem>
        ) : null}
        <BookmarkMenuItem />
        {onPickBookmarkBlock ? (
          <ActionBarMoreItem className={MSG_MENU_ITEM_CLS} onSelect={onPickBookmarkBlock}>
            <BookmarkIcon size={14} aria-hidden />
            {m.bookmark_pick_action()}
          </ActionBarMoreItem>
        ) : null}
      </ActionBarMoreContent>
    </ActionBarMore>
  );
}

// Message-level bookmark toggle in the assistant ⋯ menu (discoverability
// twin of the per-block gutter; anchors at the TOP of the whole reply).
function BookmarkMenuItem() {
  const bmApi = useBookmarks();
  const messageId = useMessage((msg) => msg.id);
  if (!bmApi) return null;
  const has =
    bmApi.byMessage.get(messageId)?.some((b) => b.blockIndex === null) ??
    false;
  return (
    <ActionBarMoreItem
      className={MSG_MENU_ITEM_CLS}
      onSelect={() => bmApi.toggle(messageId, null)}
    >
      <BookmarkIcon size={14} aria-hidden />
      {has ? m.bookmark_remove() : m.bookmark_add()}
    </ActionBarMoreItem>
  );
}

function CopyAssistantButton() {
  const [copied, setCopied] = useState(false);
  const ownText = useMessage((msg) => copyTextOfContent(msg.content as ReadonlyArray<CopyablePart>));
  // Phase 5: the last bubble of a delegation chain's display group copies the whole
  // answer the reader sees as one.
  const groupText = useMessage(
    (msg) => (msg.metadata?.custom as { groupText?: string | null } | undefined)?.groupText ?? null,
  );
  const text = groupText !== null && groupText.trim() !== "" ? groupText : ownText;
  const error = useMessage(
    (msg) => (msg.metadata?.custom as { error?: string | null } | undefined)?.error ?? null,
  );
  const errorCode = useMessage(
    (msg) =>
      (msg.metadata?.custom as { errorCode?: string | null } | undefined)?.errorCode ?? null,
  );
  const detail = errorDetailView(error, errorCode);
  const payload =
    text.trim() ||
    [detail.headline, detail.detail, detail.rawDetail].filter(Boolean).join("\n");
  const disabled = payload.length === 0;
  return (
    <button
      type="button"
      className="oc-iconbtn"
      title={m.chat_copy_response()}
      aria-label={m.chat_copy_response()}
      disabled={disabled}
      onClick={() => {
        void navigator.clipboard.writeText(payload).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <IconCheck /> : <IconCopy />}
    </button>
  );
}

/** Read the assistant reply aloud (browser TTS). Rendered only when the
 *  instance offers voice AND this browser has an engine. Toggle: reading →
 *  stop; a new read cancels the previous one (speech.ts guarantees single
 *  utterance). */
/** Auto-read: when the instance enables it, a reply that COMPLETES while this
 *  chat is open is read aloud. The ref-gated transition (non-complete →
 *  complete observed live) means history NEVER reads on load, and only the
 *  turn you just received speaks. */
function useAutoRead(text: string): void {
  const voice = useContext(VoiceConfigContext);
  const reading = useContext(ReadAloudContext);
  const autoReadId = useMessage(
    (msg) =>
      (msg.metadata?.custom as { messageId?: string } | undefined)?.messageId ??
      msg.id,
  );
  // Per-user veto: the instance opt-in only speaks for users who kept the
  // "auto read-aloud" preference on (codex P2 — the config help promises it).
  const userAllows = useUiPrefs().autoReadAloud;
  const status = useMessage(
    (msg) =>
      (msg.metadata?.custom as { status?: string } | undefined)?.status ?? "",
  );
  const prev = useRef<string | null>(null);
  useEffect(() => {
    // While the voice config is still loading, do NOT record the status — a
    // fast reply completing before the config lands would otherwise consume
    // the transition and never speak (codex P2).
    if (!voice.loaded) return;
    const was = prev.current;
    prev.current = status;
    // Auto-read speaks with the BROWSER engine only for now — a gateway
    // synthesis round-trip per reply is a separate opt-in (follow-up).
    if (
      !voice.enabled ||
      !voice.autoRead ||
      voice.engine === "gateway" ||
      !userAllows ||
      !ttsSupported()
    ) {
      return;
    }
    // Only a LIVE transition into `complete` triggers speech; the first
    // observation (was === null) is the mount of an already-settled message.
    if (status !== "complete" || was === null || was === "complete") return;
    if (!text.trim()) return;
    const ok = speakText(stripMarkdownForSpeech(text), {
      lang: resolveSpeechLang(voice.lang, getLocale()),
      rate: voice.rate,
      onEnd: () => reading.clearIf(autoReadId),
    });
    if (ok) reading.setActive({ messageId: autoReadId, phase: "playing" });
  }, [status, text, voice, reading, autoReadId, userAllows]);
}

function ReadAloudButton() {
  const voice = useContext(VoiceConfigContext);
  const reading = useContext(ReadAloudContext);
  const gatewayTts = useAction(api.voice.gatewayTts);
  const toast = useToast();
  const messageId = useMessage(
    (msg) =>
      (msg.metadata?.custom as { messageId?: string } | undefined)?.messageId ??
      msg.id,
  );
  const chatId = useMessage(
    (msg) =>
      (msg.metadata?.custom as { chatId?: string } | undefined)?.chatId ?? null,
  );
  const ownText = useMessage((msg) =>
    msg.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n"),
  );
  // Phase 5: the last bubble of a delegation's display group reads the whole answer.
  const groupText = useMessage(
    (msg) => (msg.metadata?.custom as { groupText?: string | null } | undefined)?.groupText ?? null,
  );
  const text = groupText !== null && groupText.trim() !== "" ? groupText : ownText;
  const browserEngine = voice.engine !== "gateway";
  if (!voice.enabled || !text.trim()) return null;
  if (browserEngine && !ttsSupported()) return null;
  const lang = resolveSpeechLang(voice.lang, getLocale());
  // GLOBAL state: this button is "mine" only when the chat-wide reading points
  // at THIS message — starting another message's reading releases this one.
  const mine = reading.active?.messageId === messageId;
  const loading = mine && reading.active?.phase === "loading";
  const speaking = mine && reading.active?.phase === "playing";
  const start = () => {
    // Exclusive: silence whatever was reading (any engine, any message).
    stopAllReading();
    const clean = stripMarkdownForSpeech(text);
    if (browserEngine) {
      const ok = speakText(clean, {
        lang,
        rate: voice.rate,
        onEnd: () => reading.clearIf(messageId),
      });
      reading.setActive(ok ? { messageId, phase: "playing" } : null);
      return;
    }
    if (!chatId) return;
    const generation = readGeneration;
    reading.setActive({ messageId, phase: "loading" });
    gatewayTts({ chatId, text: clean.slice(0, 1_500) })
      .then(({ mime, audioBase64 }: { mime: string; audioBase64: string }) => {
        // Superseded (stopped / another read / chat switch)? Stay silent.
        if (generation !== readGeneration) return;
        const ok = playGatewayAudio(audioBase64, mime, {
          rate: voice.rate,
          onEnd: () => reading.clearIf(messageId),
        });
        reading.setActive(ok ? { messageId, phase: "playing" } : null);
      })
      .catch((err) => {
        if (generation !== readGeneration) return;
        toast.error(m.chat_read_gateway_error(), err);
        reading.setActive(null);
      });
  };
  return (
    <button
      type="button"
      className={`oc-iconbtn${mine ? " oc-iconbtn--reading" : ""}`}
      title={mine ? m.chat_read_stop() : m.chat_read_aloud()}
      aria-label={mine ? m.chat_read_stop() : m.chat_read_aloud()}
      aria-pressed={mine}
      aria-busy={loading}
      onClick={() => {
        if (mine) {
          stopAllReading();
          reading.setActive(null);
          return;
        }
        start();
      }}
    >
      {loading ? (
        <LoaderCircle size={16} className="oc-actrow__spin" aria-hidden />
      ) : speaking ? (
        <IconVolumeStop />
      ) : (
        <IconVolume />
      )}
    </button>
  );
}

/** Floating "now reading" banner above the composer: names the state (loading
 *  vs playing) and offers a STOP that never hides — the per-message action row
 *  auto-hides on non-last messages, which made stopping an older message's
 *  reading a hover hunt. */
function ReadingBanner() {
  const reading = useContext(ReadAloudContext);
  if (!reading.active) return null;
  const loading = reading.active.phase === "loading";
  return (
    <div className="oc-reading-banner" role="status">
      {loading ? (
        <LoaderCircle size={14} className="oc-actrow__spin" aria-hidden />
      ) : (
        <Volume2 size={14} className="oc-reading-banner__pulse" aria-hidden />
      )}
      <span>
        {loading ? m.chat_reading_loading() : m.chat_reading_playing()}
      </span>
      <button
        type="button"
        className="oc-reading-banner__stop"
        onClick={() => {
          stopAllReading();
          reading.setActive(null);
        }}
      >
        {m.chat_read_stop()}
      </button>
    </div>
  );
}

function IconVolume() {
  return (
    <Icon>
      <path d="M11 5 6 9H2v6h4l5 4V5z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    </Icon>
  );
}

function IconVolumeStop() {
  return (
    <Icon>
      <path d="M11 5 6 9H2v6h4l5 4V5z" />
      <line x1="22" y1="9" x2="16" y2="15" />
      <line x1="16" y1="9" x2="22" y2="15" />
    </Icon>
  );
}

function IconCopy() {
  return (
    <Icon>
      <rect x="9" y="9" width="13" height="13" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Icon>
  );
}

function IconCheck() {
  return (
    <Icon>
      <path d="M20 6 9 17l-5-5" />
    </Icon>
  );
}

// Component overrides for MessagePrimitive.Parts (assistant-ui 0.14):
//   - file parts (media + attachments) -> MediaPart
//   - __turn_flow__ tool-call parts -> InlineTurnActivity (the interleaved
//     activity groups convertMessage anchors between the narrative paragraphs;
//     legacy un-anchored tool parts stay in metadata.custom.toolParts, rendered
//     by the grouped ToolActivity above the body). Typed loosely at this seam:
//     our components accept the structural props assistant-ui passes; the
//     exact exported component types shifted in 0.14.
//
// Assistant turns ALSO override Text -> MarkdownText (GFM rendering). User and
// system turns intentionally do NOT: a user's literal input must not be
// reinterpreted as markdown (typing `*foo*` must stay `*foo*`), so they keep the
// default plain-text renderer.
/**
 * A user turn's text with the people it names — and the agents it is addressed
 * to — marked.
 *
 * Rendered from the STORED SPANS, never by re-finding "@Name": two people can
 * share a display name, one name can contain another, and a rename must not
 * change what a past message meant. The span is the record of what was said.
 */
function MentionedText({ text }: { text: string }) {
  const mentions = useMessage(
    (msg) =>
      (
        msg.metadata?.custom as
          | {
              mentions?: Array<{
                start: number;
                end: number;
                name: string;
                isViewer: boolean;
                isAgent?: boolean;
              }> | null;
            }
          | undefined
      )?.mentions ?? null,
  );
  if (mentions === null || mentions.length === 0) return <>{text}</>;
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const [i, mention] of mentions.entries()) {
    // Defensive: a span that no longer fits the text (an edited row, an older
    // client) is skipped rather than allowed to slice it wrongly.
    if (mention.start < cursor || mention.end > text.length) continue;
    if (mention.start > cursor) out.push(text.slice(cursor, mention.start));
    out.push(
      <span
        key={`${mention.start}-${i}`}
        className={`oc-mention${mention.isViewer ? " oc-mention--self" : ""}${
          mention.isAgent === true ? " oc-mention--agent" : ""
        }`}
        title={mention.name}
      >
        {text.slice(mention.start, mention.end)}
      </span>,
    );
    cursor = mention.end;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return <>{out}</>;
}

const plainComponents = {
  File: MediaPart as never,
  Text: MentionedText as never,
};
const assistantComponents = {
  ...plainComponents,
  Text: MarkdownText,

  // DESIGN DECISION (user, 2026-07-19 — revises the earlier always-visible
  // plan): the Tools toggle gates the inline activity rows TOO. OFF = the
  // clean view, narrative only (the working label under the bubble keeps the
  // in-progress signal); ON = the ChatGPT-style interleaved activity.
  // Inline widgets (OpenClaw `show_widget`): in the BODY, never behind the Tools
  // toggle — a widget is the reply, not its work. Assistant-only like Reasoning.
  data: {
    by_name: {
      widget: WidgetPart as never,
      // A video the agent embedded by its YouTube address (`[embed url=…]`, OpenClaw
      // 2026.10.33): part of the reply too, at the place the shortcode held.
      youtube: YouTubeVideoPart as never,
      // 0.103.0 — prose that is not the answer, in the BODY and never behind the Tools
      // toggle (that toggle gates the analysis view and is off by default): the model's
      // reasoning, and the agent's work notes (ReasoningBlocks.tsx). ASSISTANT ONLY:
      // `plainComponents` also dresses the user's turns, where such prose would read as
      // something the user wrote — and the mutation refuses it there too.
      thinking: ThinkingBlock as never,
      commentary: CommentaryNote as never,
    },
  },
  tools: {
    by_name: {
      __turn_flow__: InlineTurnActivity as never,
      // NOT gated by the Tools toggle, unlike the activity rows: these are the
      // delegated agents' replies — conversation, not tool detail.
      __delegated_reply__: DelegatedReplies as never,
    },
  },
};

// User turn: a subtle, low-contrast bubble aligned right (Open WebUI style).
// Uses --muted (light grey in light, elevated grey in dark) instead of the
// high-contrast --primary, so it never flips to a tiring solid white/black.
// Per-message delete. Reads the Convex message id from metadata (authoritative,
// set in convertMessage) and calls deleteMessage. Truncate-forward semantics live
// in the mutation: deleting an assistant turn regenerates the last user turn;
// deleting a user turn removes it + all following. The cascade is destructive +
// has no undo, so the user-message variant confirms first.
function DeleteMessageButton({ kind }: { kind: "user" | "assistant" }) {
  // A delegation's display group (phase 5) is ONE answer, deleted from its FIRST bubble —
  // but that head is resolved where it can be PROVEN: the server (whole conversation) and
  // the optimistic update (covered window), from the bubble actually clicked. Sending the
  // head from here crossed a message the window did not hold (codex phase 5 pass 9 #1).
  const messageId = useMessage((m) =>
    writeTargetId(m.metadata?.custom as { messageId?: string; groupFirstId?: string | null } | undefined),
  );
  // OPTIMISTIC truncation (perceived performance, same science as the send
  // echo): the deleted turn — and everything after it — vanishes on the NEXT
  // FRAME; Convex swaps in the server truth on commit and rolls back on error.
  const del = useMutation(api.messages.deleteMessage).withOptimisticUpdate(
    deleteMessageOptimisticUpdate,
  );
  // Styled, promise-based confirm (radix AlertDialog) — replaces window.confirm.
  // BOTH roles confirm (the action is destructive either way), with copy that
  // matches the actual behavior: user = cascade, assistant = delete + regenerate.
  const confirm = useConfirm();
  const toast = useToast();
  const turnGate = useContext(TurnGateContext);
  // In-flight latch: blocks a double-fire and feeds the button's spinner state
  // (visible system status — the optimistic paths make the window tiny, but the
  // affordance must exist for the slow/failure cases).
  const [busy, setBusy] = useState(false);
  // Read/copy actions stay AVAILABLE while a turn runs (the bars are no longer
  // hidden), but DELETE keeps a guard: truncating/regenerating mid-stream would
  // race the running turn's writes.
  const isRunning = useThread((t) => t.isRunning);
  if (!messageId) return null;

  async function onDelete(): Promise<void> {
    const ok = await confirm(
      kind === "assistant"
        ? {
            title: m.chat_delete_assistant_title(),
            description: m.chat_delete_assistant_desc(),
            confirmLabel: m.chat_regenerate(),
            cancelLabel: m.chat_cancel(),
            destructive: true,
          }
        : {
            title: m.chat_delete_user_title(),
            description: m.chat_delete_user_desc(),
            confirmLabel: m.chat_delete(),
            cancelLabel: m.chat_cancel(),
            destructive: true,
          },
    );
    if (!ok) return;
    setBusy(true);
    // Assistant delete = regenerate: arm the in-flight gate THIS FRAME so the
    // thinking placeholder + composer lock engage instantly, exactly like a
    // send. The reactive machinery clears it when the regenerated reply (or its
    // failDispatch error bubble) lands.
    if (kind === "assistant") turnGate?.begin();
    try {
      await del({ messageId: messageId as Id<"messages"> });
    } catch (err) {
      // Convex already rolled the optimistic truncation back (the messages
      // visibly snap back). Release the gate — no reply will arrive to clear it
      // — and SAY WHY (e.g. the "wait for the reply to settle" guard). The old
      // `void` fire-and-forget swallowed this entirely.
      if (kind === "assistant") turnGate?.cancel();
      toast.error(m.chat_delete_error(), err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="oc-iconbtn oc-iconbtn--danger"
      title={
        isRunning
          ? m.chat_delete_while_running()
          : kind === "assistant"
            ? m.chat_delete_assistant_btn_title()
            : m.chat_delete_user_btn_title()
      }
      aria-label={m.chat_delete_message_aria()}
      aria-busy={busy}
      disabled={busy || isRunning}
      onClick={() => void onDelete()}
    >
      {busy ? (
        <LoaderCircle size={15} className="oc-iconbtn__spin" aria-hidden />
      ) : (
        <Trash2 size={15} aria-hidden />
      )}
    </button>
  );
}

// "Source" view: the EXACT stored text, verbatim — no markdown, no autocorrect,
// no transformation of any kind. This is the convention-free trust guarantee:
// for a USER turn it's exactly what was typed/sent; for an ASSISTANT turn it's
// the gateway's final text (our pipeline leaves prose byte-identical — only
// server paths are stripped for security; see bridge/sanitize.ts). It lets a
// user verify a word was not silently changed by autocorrect or by rendering.
function MessageSource() {
  const raw = useMessage(
    (m) => (m.metadata?.custom as { rawText?: string } | undefined)?.rawText ?? "",
  );
  // A DELEGATED turn can settle with an EMPTY message text while the visible
  // answer is the sub-agent's resultText (rendered by AssistantEmptyState) —
  // the source view must show THAT text, not "(no text)" under a rendered
  // reply (live report). Same correlation as the empty state: parentMessageId
  // primary, spawn-output keys fallback. The subscription only runs for the
  // empty-text case (the common turn never pays it).
  const chatId = useMessage(
    (m) => (m.metadata?.custom as { chatId?: string } | undefined)?.chatId,
  );
  const messageId = useMessage(
    (m) => (m.metadata?.custom as { messageId?: string } | undefined)?.messageId,
  );
  const toolParts = useMessage(
    (m) =>
      (
        m.metadata?.custom as
          | { allToolParts?: ToolActivityPart[]; toolParts?: ToolActivityPart[] }
          | undefined
      )?.allToolParts ??
      (m.metadata?.custom as { toolParts?: ToolActivityPart[] } | undefined)
        ?.toolParts ??
      EMPTY_TOOL_PARTS,
  );
  const subAgents = useQuery(
    api.subAgents.listSubAgents,
    raw === "" && chatId ? { chatId: chatId as Id<"chats"> } : "skip",
  ) as SubAgentRow[] | undefined;
  const delegated =
    raw === ""
      ? (subAgentRowsForMessage(
          subAgents ?? [],
          extractSpawnedChildKeys(toolParts),
          messageId,
        ).find((s) => s.status === "done" && s.resultText)?.resultText ?? "")
      : "";
  const fromSubAgent = raw === "" && delegated !== "";
  const effective = raw !== "" ? raw : delegated;
  const [copied, setCopied] = useState(false);
  // Count CODE POINTS, not UTF-16 units (`.length`), so an emoji / non-BMP char
  // does not inflate the count — the number must be trustworthy.
  const codePoints = [...effective].length;
  return (
    <div className="oc-msg__source">
      <div className="oc-msg__source-head">
        <span className="oc-msg__source-label">
          {fromSubAgent
            ? m.chat_source_label_subagent({ count: codePoints })
            : codePoints > 1
              ? m.chat_source_label_plural({ count: codePoints })
              : m.chat_source_label({ count: codePoints })}
        </span>
        <button
          type="button"
          className="oc-iconbtn"
          title={m.chat_copy_source()}
          aria-label={m.chat_copy_source()}
          onClick={() => {
            void navigator.clipboard?.writeText(effective).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1200);
            });
          }}
        >
          {copied ? <IconCheck /> : <IconCopy />}
        </button>
      </div>
      <pre className="oc-msg__source-pre">{effective.length > 0 ? effective : m.chat_source_empty()}</pre>
    </div>
  );
}

// Toggle between the rendered message and its raw source.
function SourceToggleButton({
  active,
  onToggle,
}: {
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={`oc-iconbtn${active ? " is-on" : ""}`}
      onClick={onToggle}
      aria-pressed={active}
      title={active ? m.chat_show_rendered() : m.chat_show_source()}
      aria-label={m.chat_show_source_aria()}
    >
      <Code size={15} aria-hidden />
    </button>
  );
}

// User turn: subtle right-aligned bubble + a hover/last-visible action bar with a
// delete (deleting a user turn removes it + every following turn — confirmed).
function UserMessage() {
  const [showSource, setShowSource] = useState(false);
  const ui = useUiPrefs();
  // The optimistic echo (id `optimistic-…`) is in transit until the server
  // message replaces it. While in transit, show a quiet "Envoi…" affordance
  // instead of the action bar so the user sees their message is registered +
  // being sent (esp. on a slow/overloaded/reconnecting backend).
  const sending = useMessage((msg) => msg.id.startsWith("optimistic-"));
  const touchReveal = useTouchReveal();
  // The last message's bar always shows; an older one's on hover or keyboard focus (lot 22).
  const isLast = useMessage((msg) => msg.isLast);
  // Mid-turn QUEUE: this user turn was sent while the chat was busy, so it is parked
  // behind the in-flight turn (its outbox row is `queued`). Show it as WAITING so the
  // interface makes the hold visible; it clears reactively when the drainer dispatches.
  const queued = useMessage(
    (msg) =>
      (msg.metadata?.custom as { queued?: boolean } | undefined)?.queued ===
      true,
  );
  const messageId = useMessage((msg) => msg.id);
  // TRANSCRIPT PROJECTION `on` (phase 3): what the gateway does with this input.
  const custody = useMessage(
    (msg) =>
      (msg.metadata?.custom as { custody?: string | null } | undefined)?.custody ?? null,
  );
  const custodyChatId = useMessage(
    (msg) => (msg.metadata?.custom as { chatId?: string } | undefined)?.chatId ?? null,
  );
  const { can: custodyCan } = useInstanceCapabilities(
    custody === "queued" ? (custodyChatId as ConvexId<"chats"> | null) : null,
  );
  // QUOTE-REPLY: this turn replied to one or more blocks of previous answers —
  // show each collapsed excerpt above the bubble, in the order the user picked
  // them; clicking one scrolls to (and flashes) that block. A deleted quoted
  // message keeps the stored excerpt (the click then quietly gives up —
  // focusAnchor's own retry budget) and an anchor-less passage is not clickable.
  const quotedRefs = useMessage(
    (msg) =>
      (
        msg.metadata?.custom as
          | {
              quotedRefs?: ReadonlyArray<{
                messageId?: string;
                blockIndex: number | null;
                excerpt: string;
              }> | null;
            }
          | undefined
      )?.quotedRefs ?? null,
  );
  const quoteJumpToast = useToast();
  const authorName = useMessage(
    (msg) =>
      (msg.metadata?.custom as { authorName?: string | null } | undefined)
        ?.authorName ?? null,
  );
  return (
    <MessagePrimitive.Root
      className={`oc-msg oc-msg--user${sending ? " is-sending" : ""}${
        queued ? " is-queued" : ""
      }`}
      data-message-id={messageId}
    >
      <div className="oc-msg__col oc-msg__col--user">
        <BookmarkGutter />
        {authorName !== null ? (
          // WHO WROTE IT, on a group conversation only. Above the bubble rather
          // than inside it: the text of a turn is the turn, and a name folded into
          // it would be read as part of what was said to the agent.
          <div className="oc-msg__author">{m.participants_author({ name: authorName })}</div>
        ) : null}
        {quotedRefs?.map((q, i) => (
          <button
            key={`${q.messageId ?? "orphan"}:${q.blockIndex ?? "all"}:${i}`}
            type="button"
            className="oc-msg__quote"
            title={m.quote_reply_header()}
            onClick={
              q.messageId
                ? () =>
                    jumpToQuotedAnchor(
                      q.messageId!,
                      q.blockIndex,
                      quoteJumpToast,
                    )
                : undefined
            }
          >
            <Reply size={12} aria-hidden className="oc-msg__quote-ico" />
            <span className="oc-msg__quote-text">{q.excerpt}</span>
          </button>
        )) ?? null}
        <div className="oc-msg__bubble">
          {showSource ? (
            <MessageSource />
          ) : (
            <MessagePrimitive.Parts components={plainComponents} />
          )}
        </div>
        {sending ? (
          <span className="oc-msg__sending" role="status">
            <span className="oc-msg__sending-spin" aria-hidden />
            {m.chat_message_sending()}
          </span>
        ) : queued ? (
          <span className="oc-msg__queued" role="status">
            <Clock size={12} aria-hidden />
            {m.chat_message_queued()}
          </span>
        ) : (
          <>
          {custodyBadge(custody) !== null ? (
            <CustodyBadge
              custody={custody}
              messageId={messageId}
              canWithdraw={custodyCan("discardPendingInput")}
            />
          ) : null}
          <ActionBarPrimitive.Root
            className="oc-msg__actions oc-msg__actions--user"
            autohide="never"
            data-reveal={messageActionsReveal(touchReveal, isLast)}
          >
          <BookmarkToggleButton />
          {ui.copyUser ? (
            <ActionBarPrimitive.Copy className="oc-iconbtn" title={m.chat_copy_message()}>
              <MessagePrimitive.If copied>
                <IconCheck />
              </MessagePrimitive.If>
              <MessagePrimitive.If copied={false}>
                <IconCopy />
              </MessagePrimitive.If>
            </ActionBarPrimitive.Copy>
          ) : null}
          {ui.showSource ? (
            <SourceToggleButton
              active={showSource}
              onToggle={() => setShowSource((s) => !s)}
            />
          ) : null}
          {ui.showReport ? <FeedbackButton /> : null}
          {ui.showDelete ? <DeleteMessageButton kind="user" /> : null}
          </ActionBarPrimitive.Root>
          </>
        )}
      </div>
    </MessagePrimitive.Root>
  );
}

// MULTI-AGENT: the per-message attribution chip — emoji + name of the agent that
// answered THIS turn. Reuses the header's `.oc-chip--agent` styling so the two
// read identically. Rendered only in a perTurnRouting chat (see AssistantMessage).
function MessageAgentChip({
  pool,
  agent,
}: {
  pool: PickableAgent[];
  agent: AgentRef;
}) {
  const display = findAgentDisplay(pool, agent);
  const name = display?.displayName ?? agent.agentId;
  return (
    <span
      className="oc-chip oc-chip--agent oc-msg__agent"
      title={m.chat_agent_answered({ name })}
    >
      {display?.emoji ? (
        <span className="oc-chip__emoji" aria-hidden>
          {display.emoji}
        </span>
      ) : (
        <Bot size={13} aria-hidden />
      )}
      <span className="oc-chip__label">{name}</span>
    </span>
  );
}

// Stable empty array so the toolParts selector never returns a fresh reference
// (which would defeat useMessage's memoization and churn re-renders).
const EMPTY_TOOL_PARTS: ToolActivityPart[] = [];
// Same reason: a stable empty list for the answered-run-ids selector.
const EMPTY_RUN_IDS: string[] = [];

// Animated dashed ring of the waiting/composing pill: a STATIC ring of small
// px-sized dots (the original dashed-border look) + a short accent block of 3
// bold dashes that orbits it clockwise. Dash sizes are ABSOLUTE pixels —
// pathLength units stretched the dots on a wide pill (user report) — so the
// accent's dash pattern and travel distance come from the MEASURED perimeter:
// the orbit loop wraps exactly on it (no jump), re-measured on resize.
function AntsRing() {
  const baseRef = useRef<SVGRectElement | null>(null);
  const [perimeter, setPerimeter] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = baseRef.current;
    if (!el) return;
    const measure = () => {
      let p = 0;
      try {
        p = el.getTotalLength();
      } catch {
        p = 0;
      }
      if (!p) {
        const r = el.getBoundingClientRect();
        p = 2 * (r.width + r.height);
      }
      if (p > 0) setPerimeter(Math.round(p));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el.ownerSVGElement ?? el);
    return () => ro.disconnect();
  }, []);
  return (
    <svg className="oc-empty-answer__ants" aria-hidden>
      <rect ref={baseRef} />
      {perimeter !== null ? (
        <rect
          className="oc-ants-accent"
          style={
            {
              // 3 dashes of the base cadence (3px dash / 3px gap), then one
              // big gap covering the rest of the path.
              strokeDasharray: `3 3 3 3 3 ${Math.max(perimeter - 15, 6)}`,
              // Constant orbital SPEED whatever the pill size (~4ms per px),
              // stepping one base period (6px) at a time — the chaser look.
              animationDuration: `${Math.max(perimeter * 4, 800)}ms`,
              animationTimingFunction: `steps(${Math.max(Math.round(perimeter / 6), 8)}, end)`,
              "--oc-ants-p": `${perimeter}px`,
            } as React.CSSProperties
          }
        />
      ) : null}
    </svg>
  );
}

// The "empty bubble" guard (the headline sub-agent fix): when a SETTLED assistant
// turn has NO visible answer — the delegated-and-waiting case where the parent
// finalizes complete with empty text — render a clear, designed inline note RIGHT
// WHERE THE ANSWER WOULD BE instead of a blank bubble. The decision is the pure,
// tested `assistantEmptyState`; this component supplies it the message facts + the
// chat's sub-agent rows and renders the result.
//
// COEXISTS with the in-context sub-agent card (MessageSubAgents), which now lives
// ONLY in the analysis view's meta group. So in the ANALYSIS view this defers the
// running/failed detail to the card (returns null to avoid doubling it); in the
// CLEAN view (card hidden) it surfaces the WAITING and FAILED notes ITSELF so a
// delegated turn is never a blank bubble. The DONE result is the turn's answer and
// renders as markdown ALWAYS (both views); the GENERIC "acted but answered nothing"
// note covers the rest.
//
// Returns null for a normal turn (there IS an answer) or an in-flight / errored
// turn (the thinking indicator / RunStatus error card already cover those), so it
// is inert on every healthy message.
/**
 * The delegated agents' own replies, INSIDE a merged hand-off continuation — at
 * the point convertMessage placed them (`continuationAt`): after what the turn
 * said, before the conclusion. Same one-line attribution as the empty-state
 * fallback, so the reader is never led to credit the agent they are talking to
 * with words another agent wrote. Renders nothing until a child has a reply.
 */
function DelegatedReplies(props: { args?: { slot?: DelegatedSlot } }) {
  const chatId = useMessage(
    (msg) => (msg.metadata?.custom as { chatId?: string } | undefined)?.chatId,
  );
  const messageId = useMessage(
    (msg) =>
      (msg.metadata?.custom as { messageId?: string } | undefined)?.messageId,
  );
  // The same owner-scoped subscription the empty state and the monitor hold —
  // Convex dedupes it, so this adds no query.
  const subAgents = useQuery(
    api.subAgents.listSubAgents,
    chatId ? { chatId: chatId as Id<"chats"> } : "skip",
  ) as SubAgentRow[] | undefined;
  // THIS slot's replies only: a bubble with several continuations places each batch
  // before its own conclusion (convertMessage.ts `continuationSlots`).
  const replies = delegatedRepliesFor(subAgents, messageId, props.args?.slot);
  if (replies.length === 0) return null;
  return (
    <>
      {replies.map((r) => (
        <div key={r.childSessionKey} className="oc-delegated-reply">
          {r.agentId ? (
            <div className="oc-empty-answer__from" role="note">
              <CornerDownRight size={13} aria-hidden />
              <span>{m.assistant_empty_done_from({ agent: r.agentId })}</span>
            </div>
          ) : null}
          <AgentMarkdown text={r.resultText} />
        </div>
      ))}
    </>
  );
}

function AssistantEmptyState({ show }: { show: boolean }) {
  const status = useMessage(
    (msg) => (msg.metadata?.custom as { status?: string } | undefined)?.status,
  );
  // A steer segment answers nothing by itself: no empty-state verdict on it.
  const interrupted = useMessage((msg) => {
    const meta = msg.metadata?.custom as { interruption?: TurnInterruption; status?: string } | undefined;
    return turnInterrupted(meta?.interruption, meta?.status);
  });
  const steerSegment = useMessage(
    (msg) =>
      (msg.metadata?.custom as { steerSegment?: boolean } | undefined)?.steerSegment === true,
  );
  const chatId = useMessage(
    (msg) => (msg.metadata?.custom as { chatId?: string } | undefined)?.chatId,
  );
  // Boolean selectors -> re-render only on the empty<->non-empty crossing, not on
  // every streamed token.
  const hasText = useMessage((msg) =>
    messageHasText(
      msg.content as ReadonlyArray<{ type?: string; text?: unknown }>,
    ),
  );
  // An inline widget is a visible answer too (a widget-only turn has no text).
  const hasMedia = useMessage((msg) =>
    (msg.content as ReadonlyArray<{ type?: string; name?: string }>).some(
      (p) => p?.type === "file" || (p?.type === "data" && p.name === "widget"),
    ),
  );
  const toolParts = useMessage(
    (msg) =>
      (
        msg.metadata?.custom as
          | { allToolParts?: ToolActivityPart[]; toolParts?: ToolActivityPart[] }
          | undefined
      )?.allToolParts ??
      (msg.metadata?.custom as { toolParts?: ToolActivityPart[] } | undefined)
        ?.toolParts ??
      EMPTY_TOOL_PARTS,
  );
  // Owner-scoped + reactive. Convex dedupes this with the sub-agent monitor's
  // identical subscription, so every assistant row shares ONE network query; it
  // returns [] for a chat with no sub-agents (the common case) — bounded cost.
  const subAgents = useQuery(
    api.subAgents.listSubAgents,
    chatId ? { chatId: chatId as Id<"chats"> } : "skip",
  ) as SubAgentRow[] | undefined;
  // The Convex message _id (convertMessage surfaces it as custom.messageId) = the
  // bridge's `parentMessageId` → the robust, message-precise correlation key.
  const messageId = useMessage(
    (msg) =>
      (msg.metadata?.custom as { messageId?: string } | undefined)?.messageId,
  );
  const settledAt = useMessage(
    (msg) =>
      (msg.metadata?.custom as { settledAt?: number | null } | undefined)
        ?.settledAt ?? undefined,
  );
  const delegatedInline = useMessage(
    (msg) =>
      (msg.metadata?.custom as { hasContinuation?: boolean } | undefined)
        ?.hasContinuation === true,
  );
  const answeredChildRunIds = useMessage(
    (msg) =>
      (msg.metadata?.custom as { answeredChildRunIds?: string[] } | undefined)
        ?.answeredChildRunIds ?? EMPTY_RUN_IDS,
  );
  // PROJECTION `on`: the hand-off's facts (convertMessage `handOff`) — the bubble is composed
  // from its rows, the resumes the chat holds, and whether the reader wrote again.
  const handOff = useMessage(
    (msg) => (msg.metadata?.custom as { handOff?: HandOffFacts } | undefined)?.handOff ?? null,
  );
  // R4: the text this bubble carries is shown once, in an earlier bubble of its group.
  const repeatWithheld = useMessage(
    (msg) => (msg.metadata?.custom as { repeatWithheld?: boolean } | undefined)?.repeatWithheld === true,
  );

  // Re-evaluate when a "composing" grace window elapses: the pure decision is
  // time-dependent there (child done -> announce still expected) and nothing
  // else re-renders this component at the deadline.
  const [, bumpClock] = useState(0);
  const state = assistantEmptyState(
    {
      status,
      hasText: hasText || repeatWithheld,
      hasMedia,
      settledAt,
      delegatedInline,
      answeredChildRunIds,
      ...(handOff !== null
        ? {
            projected: handOff.projected,
            resumedChildRunIds: handOff.resumedChildRunIds,
            resumedChildKeys: handOff.resumedChildKeys,
            laterUserTurn: handOff.laterUserTurn,
          }
        : {}),
    },
    toolParts,
    // NOT `?? []` — undefined means "the query has not answered", and collapsing
    // that into "no sub-agents" made a settled hand-off read as a turn that
    // returned nothing.
    subAgents,
    messageId,
  );
  // `waiting` carries one ONLY when it is unbacked (no correlated row): that note
  // expires back to the terminal verdict, and nothing else would re-render us at
  // the deadline.
  const recheckAt =
    state.kind === "composing"
      ? (state.recheckAt ?? null)
      : state.kind === "waiting"
        ? (state.recheckAt ?? null)
        : null;
  useEffect(() => {
    if (recheckAt === null) return;
    const t = window.setTimeout(
      () => bumpClock((n) => n + 1),
      Math.max(recheckAt - Date.now(), 0) + 250,
    );
    return () => window.clearTimeout(t);
  }, [recheckAt]);
  // A turn the gateway cut says so itself (TurnInterruptionNotice): "returned nothing"
  // under it would blame the agent for the gateway's restart.
  if (state.kind === "none" || steerSegment || interrupted) return null;

  // PROJECTION `on`: ONE waiting signal, the thread's (TurnActivityIndicator, quiet: a
  // static mark, no animation), anchored under this bubble and ended by the resume itself
  // (subAgents.turnActivity). A second note here said the same thing twice. What this
  // decision still does in `on` is refuse the delayed fallback: the child's raw reply is
  // never pasted into the hand-off bubble (assistantEmptyState `projected`).
  if (handOff?.projected === true && (state.kind === "composing" || state.kind === "waiting")) {
    return null;
  }

  if (state.kind === "composing") {
    // The child finished; the parent's merged reply is on its way. Same pill
    // chrome as "waiting" — the orbiting ring signals live work — with a
    // dedicated wording. Shown in BOTH views (the analysis card has no
    // composing notion).
    return (
      <div className="oc-empty-answer oc-empty-answer--waiting" role="status">
        <AntsRing />
        <LoaderCircle size={15} className="oc-empty-answer__spin" aria-hidden />
        <span className="oc-empty-answer__text">
          {state.taskName
            ? m.assistant_empty_composing_named({ task: state.taskName })
            : m.assistant_empty_composing()}
        </span>
      </div>
    );
  }

  if (state.kind === "failed") {
    // In the ANALYSIS view the in-context sub-agent CARD owns the failure (its
    // destructive box + reason) — defer, else we'd double it. In the CLEAN view the
    // card is hidden (it now lives in the Outils-gated meta group), so the bubble
    // would otherwise be BLANK on a failed delegation — render the failure prose so
    // it stays un-missable (the persistent composer beacon is the chat-level echo).
    // …unless the card has no failure to show (`cardSilent`, a child the gateway
    // aborted): deferring there left the bubble blank.
    if (show && state.cardSilent !== true) return null;
    return (
      <div className="oc-empty-answer oc-empty-answer--failed" role="status">
        <Bot size={15} className="oc-empty-answer__icon" aria-hidden />
        <span className="oc-empty-answer__text">
          {state.taskName
            ? m.assistant_empty_failed_named({
                task: state.taskName,
                reason: state.reason,
              })
            : m.assistant_empty_failed({ reason: state.reason })}
        </span>
      </div>
    );
  }

  if (state.kind === "waiting") {
    // The running CARD already shows this turn's delegation in the analysis view;
    // only the clean view (which hides running cards) needs the prose so the
    // settled-empty bubble is never blank.
    //
    // …EXCEPT when there is no card to defer to. An UNBACKED waiting (marked by its
    // expiry stamp) means no sub-agent row correlated, and `MessageSubAgents`
    // returns null in exactly that case — so deferring left the analysis view with
    // neither card nor note: a blank bubble, the one thing this component exists to
    // prevent. The note is rendered in both views there.
    if (show && state.recheckAt === undefined) return null;
    return (
      <div className="oc-empty-answer oc-empty-answer--waiting" role="status">
        {/* Animated dashed ring: the dots orbit the pill while the delegated
            work runs. pathLength normalizes the perimeter so the dash pattern
            marches seamlessly whatever the pill's size. */}
        <AntsRing />
        <LoaderCircle size={15} className="oc-empty-answer__spin" aria-hidden />
        <span className="oc-empty-answer__text">
          {state.taskName
            ? m.assistant_empty_waiting_named({ task: state.taskName })
            : m.assistant_empty_waiting()}
        </span>
      </div>
    );
  }

  if (state.kind === "done") {
    // The sub-agent's result IS this turn's answer. It used to render exactly
    // like a normal reply, on the view that "a sub-agent produced this" belonged
    // to the gated in-thread card — but the reader then attributes to the agent
    // they are talking to a text that agent never wrote, and cannot tell a
    // delegated answer from its own. The gateway's own console names the source
    // ("De <agent>"); so does this now, on one quiet line above the answer.
    if (!state.resultText) return null;
    return (
      <>
        {state.agentId ? (
          <div className="oc-empty-answer__from" role="note">
            <CornerDownRight size={13} aria-hidden />
            <span>{m.assistant_empty_done_from({ agent: state.agentId })}</span>
          </div>
        ) : null}
        <AgentMarkdown text={state.resultText} />
      </>
    );
  }

  return (
    <div className="oc-empty-answer oc-empty-answer--generic" role="status">
      <Bot size={15} className="oc-empty-answer__icon" aria-hidden />
      <span className="oc-empty-answer__text">{m.assistant_empty_generic()}</span>
    </div>
  );
}

// Assistant turn: NO background bubble — content sits on the page background and
// fills the readable column (Open WebUI style). An avatar + name header carries
// the identity; RunStatus shows the live status (and hides itself when done).
function AssistantMessage() {
  const [showSource, setShowSource] = useState(false);
  const ui = useUiPrefs();
  const touchReveal = useTouchReveal();
  // The last message's bar always shows; an older one's on hover or keyboard focus (lot 22).
  const isLast = useMessage((msg) => msg.isLast);
  // "Reply to a block…" and "Bookmark a block…" (the ⋯ menu): the list of blocks
  // is the MESSAGE's, so it outlives the action bar, which unmounts when the
  // pointer leaves the message.
  const [quotePickOpen, setQuotePickOpen] = useState(false);
  const [bookmarkPickOpen, setBookmarkPickOpen] = useState(false);
  const bmApi = useBookmarks();
  // Avatar = active charte graphique (logo / Atrium mark / initials); name = the
  // responding AGENT's display name (falls back to the brand label for a
  // single-agent user). Replaces the hardcoded "OC" / "OpenClaw".
  const identity = useAssistantIdentity();
  const messageId = useMessage((msg) => msg.id);
  // The bubbles whose blocks the ⋯'s lists hold (lot 21): a delegation's answer is
  // ONE answer across consecutive bubbles and only its last one has a ⋯, so its
  // lists hold every settled bubble of the answer, in reading order.
  const groupMembers = useMessage(
    (msg) =>
      (msg.metadata?.custom as { groupMembers?: GroupMember[] | null } | undefined)
        ?.groupMembers ?? null,
  );
  const listLive = useMessage((msg) => msg.status?.type === "running");
  const sources = useMemo(
    () => listSources(messageId, listLive, groupMembers),
    [messageId, listLive, groupMembers],
  );
  // The blocks of those bubbles that carry a bookmark: set in "Bookmark a block…".
  const byMessage = bmApi?.byMessage;
  const bookmarkedBlocks = useMemo(
    () =>
      new Set(
        sources.flatMap((id) =>
          (byMessage?.get(id) ?? []).flatMap((b) =>
            b.blockIndex === null ? [] : [blockKey(id, b.blockIndex)],
          ),
        ),
      ),
    [byMessage, sources],
  );
  // Quote-reply staging target (the CURRENT chat — keyed store, leak-proof).
  const quoteChatId = useContext(QuoteChatIdContext);
  const quoteAddToast = useToast();
  // Stage one more passage, or say why not. The bound is the server's, mirrored
  // client-side: refusing the click is honest, letting the send fail is not. The
  // reason is RETURNED, for the surface the person acted on to say it there (lot
  // 24): a block's list in its dialog, the gutter beside its row; the header's
  // whole-message quote in a toast.
  const stageQuote = useCallback(
    (chatId: string, quote: PendingQuote): string | null =>
      quoteRefusalText(addPendingQuote(chatId, quote)),
    [],
  );
  // Whole-message quote source (header ↩ next to the agent name — same two
  // levels as bookmarks: header = message, gutter = block). The STORED final
  // text, not the streaming DOM.
  // Phase 5: the header of a delegation's display group quotes the whole answer.
  const quoteRawText = useMessage(
    (msg) =>
      (msg.metadata?.custom as { groupText?: string | null } | undefined)?.groupText ??
      (msg.metadata?.custom as { rawText?: string } | undefined)?.rawText ??
      "",
  );
  const quoteRunning = useMessage((msg) => msg.status?.type === "running");
  // DELEGATED turn (empty text, visible answer = the sub-agent's resultText,
  // rendered by AssistantEmptyState): the header reply must quote THAT text.
  // Reuses assistantEmptyState's OWN decision (not a bare find(done)): with a
  // done child NEXT TO a running/failed one the bubble shows the wait/failure,
  // and quoting an invisible result would mislead (codex P2). Subscription is
  // skip-unless-empty; Convex dedupes it with the empty-state's/monitor's.
  const quoteMetaChatId = useMessage(
    (m) => (m.metadata?.custom as { chatId?: string } | undefined)?.chatId,
  );
  const quoteMetaMessageId = useMessage(
    (m) => (m.metadata?.custom as { messageId?: string } | undefined)?.messageId,
  );
  const quoteMetaStatus = useMessage(
    (m) => (m.metadata?.custom as { status?: string } | undefined)?.status,
  );
  const quoteHasMedia = useMessage((m) =>
    (m.content as ReadonlyArray<{ type?: string }>).some(
      (p) => p?.type === "file",
    ),
  );
  const quoteToolParts = useMessage(
    (m) =>
      (
        m.metadata?.custom as
          | { allToolParts?: ToolActivityPart[]; toolParts?: ToolActivityPart[] }
          | undefined
      )?.allToolParts ??
      (m.metadata?.custom as { toolParts?: ToolActivityPart[] } | undefined)
        ?.toolParts ??
      EMPTY_TOOL_PARTS,
  );
  const quoteSubAgents = useQuery(
    api.subAgents.listSubAgents,
    quoteRawText === "" && quoteMetaChatId
      ? { chatId: quoteMetaChatId as Id<"chats"> }
      : "skip",
  ) as SubAgentRow[] | undefined;
  const quoteEmptyState =
    quoteRawText === ""
      ? assistantEmptyState(
          { status: quoteMetaStatus, hasText: false, hasMedia: quoteHasMedia },
          quoteToolParts,
          quoteSubAgents,
          quoteMetaMessageId,
        )
      : null;
  const quoteEffectiveText =
    quoteRawText !== ""
      ? quoteRawText
      : quoteEmptyState?.kind === "done"
        ? (quoteEmptyState.resultText ?? "")
        : "";
  // Anchored thread-activity indicator: render under THIS bubble when the
  // live sub-agent work is anchored here (see TurnActivityAnchorContext).
  const anchorCtx = useContext(TurnActivityAnchorContext);
  const anchoredHere =
    anchorCtx !== null && anchorCtx.messageId === messageId ? anchorCtx : null;
  // A QUEUED user turn's synthetic upcoming-message placeholder (assistant-ui shows it
  // only because ANOTHER turn is streaming; it carries no status of its own) is
  // redundant with the queued USER message's "En attente" badge. `status===undefined`
  // + last user turn queued identifies exactly that placeholder — suppress the whole
  // phantom "Atrium · En attente" row (see the early return below, AFTER all hooks) so
  // the queue shows ONE indicator. A real streaming turn (status defined) is untouched.
  const placeholderStatus = useMessage(
    (m) => (m.metadata?.custom as { status?: string } | undefined)?.status,
  );
  const lastUserTurnQueued = useContext(QueuedTurnContext);
  // A steer segment that shows nothing once tool work is hidden (steerSegmentView.ts).
  const steerSegmentIsSilent = useMessage((msg) =>
    steerSegmentSilent(
      (msg.metadata?.custom as { steerSegment?: boolean } | undefined)?.steerSegment === true,
      msg.content as ReadonlyArray<{ type?: string; text?: unknown; name?: string }>,
    ),
  );
  // Phase 5 (projection `on`): consecutive bubbles of one delegation chain read as ONE
  // answer — a follower shows no avatar/name, a member continued below no action bar.
  const groupFollows = useMessage(
    (msg) => (msg.metadata?.custom as { groupFollows?: boolean } | undefined)?.groupFollows === true,
  );
  const groupContinues = useMessage(
    (msg) => (msg.metadata?.custom as { groupContinues?: boolean } | undefined)?.groupContinues === true,
  );
  // Auto read-aloud (per-instance opt-in): speaks a reply that completes live.
  const autoReadText = useMessage((msg) =>
    msg.content
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n"),
  );
  useAutoRead(autoReadText);
  // MULTI-AGENT: in a perTurnRouting chat each reply names the agent that answered
  // it (per-message, inheriting the user turn's agent — see perTurnAgent.ts). A
  // single-agent chat keeps the identity name EXACTLY as before.
  //   - Message IN the map, resolved → that agent.
  //   - Message IN the map, null (an unrouted turn, e.g. pre-flip history) → the
  //     chat's PRIMARY (it answered in the single-agent era).
  //   - Message ABSENT (the synthetic in-flight placeholder) → the just-routed
  //     agent, so it does not flash the wrong identity before the real one lands.
  const routing = useChatRouting();
  const perMsgAgent =
    routing && routing.perTurnRouting
      ? routing.messageAgents.has(messageId)
        ? (routing.messageAgents.get(messageId) ?? routing.primary)
        : routing.fallbackAgent
      : null;
  // Per-message identity override for RunStatus: the "…{name} is processing…"
  // long-wait reassurance must name the agent THIS turn is routed to, not the
  // chat primary. Scoped to RunStatus only — the avatar stays brand-uniform. Falls
  // back to the chat identity (same object) on a single-agent chat → no change.
  const pool = routing?.pool;
  // IMPORTED history: the agent that answered, in the deployment this
  // conversation came from. Nothing here can resolve it — it is a name, not a
  // reference — and it takes precedence precisely because the fallback below
  // would otherwise attribute the reply to whichever agent this chat is bound
  // to now, which is the false attribution the label exists to prevent.
  const importedAgentLabel = useMessage(
    (msg) =>
      (msg.metadata?.custom as { importedAgentLabel?: string | null } | undefined)
        ?.importedAgentLabel ?? null,
  );
  const messageIdentity = useMemo<AssistantIdentity>(() => {
    if (importedAgentLabel !== null) {
      return { ...identity, agentName: importedAgentLabel, agentEmoji: null };
    }
    if (!perMsgAgent) return identity;
    const d = findAgentDisplay(pool ?? [], perMsgAgent);
    return {
      ...identity,
      agentName: d?.displayName ?? perMsgAgent.agentId,
      agentEmoji: d?.emoji ?? null,
    };
  }, [importedAgentLabel, perMsgAgent, identity, pool]);
  // Suppress the queued synthetic placeholder entirely (its "En attente" lives on the
  // user message badge). Placed AFTER all hooks — Rules of Hooks.
  if (placeholderStatus === undefined && lastUserTurnQueued) return null;
  // The part of a run before a steered input cut it (projection `on`, CU-20) is tool
  // work only, and the clean view hides tool work: nothing to show there — the answer
  // is the next segment, under the steered message.
  if (steerSegmentIsSilent && !ui.showTools) return null;
  // NOTE (deliberate): a COMPLETE-but-empty assistant row (the silent
  // sessions_spawn parent whose reply arrives as a later spontaneous turn) is
  // NOT suppressed — AssistantEmptyState already renders it as an explanatory
  // line, and suppressing the row would also swallow the compaction marker
  // (codex R2 P2 vs R3 P2: rendering an honest explainer beats hiding a row).
  return (
    <MessagePrimitive.Root
      className={`oc-msg oc-msg--assistant oc-reveal-host${groupFollows ? " oc-msg--group-follow" : ""}${
        groupContinues ? " oc-msg--group-continues" : ""
      }`}
      data-message-id={messageId}
    >
      {groupFollows ? (
        <span className="oc-msg__avatar oc-msg__avatar--group" aria-hidden />
      ) : (
        <BrandAvatar className="oc-msg__avatar" />
      )}
      <div className="oc-msg__col">
        {groupFollows ? null : (
        <div className="oc-msg__name">
          {perMsgAgent ? (
            <MessageAgentChip pool={routing!.pool} agent={perMsgAgent} />
          ) : (
            <>
              {identity.agentEmoji ? (
                <span className="oc-msg__name-emoji" aria-hidden>
                  {identity.agentEmoji}
                </span>
              ) : null}
              {assistantDisplayName(identity)}
            </>
          )}
          {/* Whole-message bookmark, placed FROM THE TOP of the bubble (where
              its marker will sit) — quicker than digging into the bottom ⋯
              menu on a long reply (user request). */}
          <BookmarkToggleButton header />
          {/* Whole-message quote-reply, at the agent-name level (user request):
              header = reply to the message, gutter = reply to one block. */}
          {quoteChatId !== null &&
          !messageId.startsWith("optimistic-") &&
          !quoteRunning &&
          quoteEffectiveText !== "" ? (
            <button
              type="button"
              className="oc-bmk-headbtn oc-reveal oc-hit"
              title={m.quote_reply_message_button()}
              aria-label={m.quote_reply_message_button()}
              onClick={() => {
                const excerpt = previewFromText(
                  quoteEffectiveText,
                  QUOTE_EXCERPT_CLIENT_MAX,
                );
                if (excerpt === "") return;
                const refused = stageQuote(quoteChatId, {
                  messageId,
                  blockIndex: null,
                  excerpt,
                });
                if (refused !== null) quoteAddToast.error(refused);
              }}
            >
              <Reply size={13} />
            </button>
          ) : null}
        </div>
        )}
        <div className="oc-msg__body">
          {/* Live turn clock (ChatGPT-style "Working for 5 min 21 s"): renders
              only while THIS message streams; the final duration stays in the
              ⋯ menu. Above the meta blocks so the in-flight turn reads as a
              dated, delimited section of the thread. */}
          <TurnClock />
          {/* "Outils" ON = the ANALYSIS view: ONE grouped meta block above the answer
              (a single subtly-ruled container so it reads as this turn's metadata, as
              one block) holding — in order — the sub-agent monitor (the child run(s)
              this turn delegated, opening the secondary-conversation panel), the tool
              activity (summary + click-to-expand ToolCards), and the Sources block
              (what memory/document plugins fed the LLM). All three share the same
              ActivityRow chrome (left icon+label / right status+chevron). OFF = the
              CLEAN, content-focused view: the block is hidden; the in-progress signal
              is carried by RunStatus below and any FAILED child stays reachable via
              the persistent SubAgentFailureBeacon near the composer, so nothing about
              an active treatment is lost. Everything BELOW the block is purely the
              agent's returned message (text + delivered files), un-mixed; above-the-
              body also keeps streamed text in view of the bottom-following scroll. */}
          {/* Cron mutations are ALWAYS visible (like the compaction marker):
              the user must notice their prompt produced/changed scheduled
              jobs even in the clean view — that's conversation-level info,
              not tool-call detail. The PLAN block, however, is treatment
              detail: Tools OFF = message-focused view (user decision,
              2026-07-19 — revises the always-visible 0.55.0 choice). */}
          <div className="oc-msg__meta oc-msg__meta--cron">
            <CronActivity />
          </div>
          {ui.showTools ? (
            <div className="oc-msg__meta">
              <PlanActivity />
              <MessageSubAgents />
              <ToolActivity />
              <SourcesActivity />
            </div>
          ) : null}
          {/* Gateway compaction marker — ALWAYS visible (outside the tools
              toggle): it explains a long pre-answer wait and the agent's
              condensed older memory, which is conversation-level information,
              not tool telemetry. Renders null on the (vast) majority of turns. */}
          <CompactionNotice />
          {/* Model fallback marker — same standing: which model answered is about
              the conversation, not about a tool. Null on almost every turn. */}
          <ModelFallbackNotice />
          {showSource ? (
            <MessageSource />
          ) : (
            <MessagePrimitive.Parts components={assistantComponents} />
          )}
          {/* The gateway's own status notices for this reply (a usage line, a
              diagnostic): under the answer, never inside it. Null on almost every turn. */}
          <GatewayNotices />
          {/* A turn the gateway cut (a restart, a stop): what happened, under the work
              it interrupted. Null on almost every turn. */}
          <TurnInterruptionNotice />
          {/* Empty-bubble guard: a settled turn that delegated to a sub-agent and
              returned no text renders a clear waiting/generic note here (where the
              answer would be) instead of a blank bubble. The FAILED case is owned
              by the in-context sub-agent card below; `show` lets the running note
              defer to the running card in the analysis view (no duplicate). Inert
              on a normal or in-flight turn (renders null). HIDDEN while the raw
              SOURCE view is open — MessageSource already shows the delegated
              result's raw text, so rendering it here too would duplicate the
              answer under its own source. */}
          {showSource ? null : <AssistantEmptyState show={ui.showTools} />}
          {/* What the agent ASKED during this turn — always visible, whatever the
              tools toggle: a question waiting on the reader is conversation. */}
          <MessageAgentRequests />
          {/* RunStatus reads the assistant identity for its long-wait label; scope
              it to the per-message routed agent so the reassurance names the right
              one (the override equals the chat identity on a single-agent chat). */}
          <AssistantIdentityContext.Provider value={messageIdentity}>
            <RunStatus />
          </AssistantIdentityContext.Provider>
          {anchoredHere !== null ? (
            <TurnActivityIndicator
              quiet={anchoredHere.quiet === true}
              running={anchoredHere.running}
              since={anchoredHere.workingSince}
              progress={anchoredHere.progressSummary ?? null}
              anchored
            />
          ) : null}
        </div>
        {/* The lists of the ⋯ — a bubble continued below has none (its blocks are
            listed by the ⋯ of the answer's last bubble). A pick names the bubble its
            block belongs to: quoting or marking a block of an earlier bubble of the
            answer targets THAT bubble, never the one whose ⋯ opened the list. */}
        {quoteChatId !== null && !messageId.startsWith("optimistic-") && !groupContinues ? (
          <BlockPicker
            kind="quote"
            open={quotePickOpen}
            onOpenChange={setQuotePickOpen}
            messageId={messageId}
            sources={sources}
            onPick={(choice) =>
              stageQuote(quoteChatId, {
                messageId: choice.messageId,
                blockIndex: choice.blockIndex,
                excerpt: choice.excerpt,
              })
            }
          />
        ) : null}
        {bmApi !== null && !messageId.startsWith("optimistic-") && !groupContinues ? (
          <BlockPicker
            kind="bookmark"
            open={bookmarkPickOpen}
            onOpenChange={setBookmarkPickOpen}
            messageId={messageId}
            sources={sources}
            marked={bookmarkedBlocks}
            onPick={(choice) =>
              bmApi.toggle(choice.messageId, choice.blockIndex).then(bookmarkRefusalText)
            }
          />
        ) : null}
        <BookmarkGutter
          messageLevelMarkers={false}
          onReplyToBlock={
            quoteChatId !== null && !messageId.startsWith("optimistic-")
              ? (blockIndex, excerpt) =>
                  stageQuote(quoteChatId, {
                    messageId,
                    blockIndex,
                    excerpt,
                  })
              : undefined
          }
        />
        {/* Per-message actions, hidden while a turn runs + revealed on hover for
            non-last turns (always shown on the last). Copy + Delete. Deleting an
            assistant turn truncates from here and REGENERATES the last user turn
            (see messages.deleteMessage) — no confirm (recoverable). */}
        {groupContinues ? null : (
        <ActionBarPrimitive.Root
          className="oc-msg__actions"
          autohide="never"
          data-reveal={messageActionsReveal(touchReveal, isLast)}
        >
          {ui.copyAssistant ? <CopyAssistantButton /> : null}
          <ReadAloudButton />
          {ui.showReport ? <FeedbackButton /> : null}
          {ui.showDelete ? <DeleteMessageButton kind="assistant" /> : null}
          {/* ChatGPT-style: the ⋯ menu closes the row (rightmost) and hosts the
              datetime header + the source toggle + branching. */}
          <AssistantMoreMenu
            sourceShown={ui.showSource}
            sourceActive={showSource}
            onToggleSource={() => setShowSource((s) => !s)}
            onPickBlock={
              quoteChatId !== null &&
              !messageId.startsWith("optimistic-") &&
              sources.length > 0 &&
              quoteEffectiveText !== ""
                ? () => setQuotePickOpen(true)
                : undefined
            }
            onPickBookmarkBlock={
              bmApi !== null &&
              !messageId.startsWith("optimistic-") &&
              sources.length > 0 &&
              quoteEffectiveText !== ""
                ? () => setBookmarkPickOpen(true)
                : undefined
            }
          />
        </ActionBarPrimitive.Root>
        )}
      </div>
    </MessagePrimitive.Root>
  );
}

function SystemMessage() {
  const messageId = useMessage((msg) => msg.id);
  return (
    <MessagePrimitive.Root
      className="oc-msg oc-msg--system"
      data-message-id={messageId}
    >
      <div className="oc-msg__body">
        <MessagePrimitive.Parts components={plainComponents} />
      </div>
    </MessagePrimitive.Root>
  );
}

// NOTE: the send->first-token "thinking" gap is filled by assistant-ui's own
// upcoming-message placeholder (it injects an assistant frame whenever the
// runtime is `isRunning` and the last message is not an assistant). That
// placeholder carries no status, so RunStatus renders it as the thinking label (see
// runStatusView's `undefined` case) and hands off seamlessly to the real
// streaming doc. We deliberately do NOT render a second gap-filler frame here —
// doing so double-stacks the assistant avatar/name during every gap.

// Composer attachment chip (BUG-2 fix). Without an `Attachment` component
// passed to <ComposerPrimitive.Attachments>, assistant-ui's getComponent
// returns undefined for every attachment type and renders NOTHING — so a
// selected file was added to the composer state but stayed INVISIBLE (no chip,
// no upload status, no error surfaced): "the import does nothing, no trace".
// This chip restores the missing feedback for ALL types (images + documents):
// an icon, the filename, the live upload status, and a remove button.
// QUOTE-REPLY jump: scroll+flash the quoted anchor, with an HONEST failure
// when the target is gone (deleted, or evicted from the message window) —
// focusAnchor alone retries then gives up silently, leaving a dead-looking
// button (codex P2). Sync presence check: the thread renders the whole
// loaded window (no virtualization), so absence == not loaded.
function jumpToQuotedAnchor(
  messageId: string,
  blockIndex: number | null,
  toast: ReturnType<typeof useToast>,
): void {
  const mounted = document.querySelector(
    `[data-message-id="${CSS.escape(messageId)}"]`,
  );
  if (mounted === null) {
    // NO rows mounted at all = the thread is still loading (a re-opened chat
    // renders its composer + chip before listByChat lands) — defer to
    // focusAnchor's own ~6s retry instead of a false "gone" (codex P2). With
    // rows mounted, absence is real (deleted / evicted from the window).
    if (document.querySelector("[data-message-id]") !== null) {
      toast.error(m.quote_reply_target_gone());
      return;
    }
  }
  focusAnchor(messageId, blockIndex, "smooth");
}

// QUOTE-REPLY composer chips: the staged "replying to" excerpts, each
// cancellable ON ITS OWN, clicking a text scrolls back to that block. Reads the
// per-chat store — a quote staged in another chat never shows here.
function QuoteChip({ chatId }: { chatId: ConvexId<"chats"> }) {
  const quotes = usePendingQuotes(chatId);
  const toast = useToast();
  if (quotes.length === 0) return null;
  return (
    <div className="oc-composer__quotes" role="group" aria-label={m.quote_reply_chip_aria()}>
      {quotes.map((quote) => (
        <div className="oc-composer__quote" key={pendingQuoteKey(quote)}>
          <Reply size={13} aria-hidden className="oc-composer__quote-ico" />
          <button
            type="button"
            className="oc-composer__quote-text"
            title={m.quote_reply_header()}
            onClick={() => jumpToQuotedAnchor(quote.messageId, quote.blockIndex, toast)}
          >
            {quote.excerpt}
          </button>
          <button
            type="button"
            className="oc-composer__quote-x"
            aria-label={m.quote_reply_cancel()}
            onClick={() => removePendingQuote(chatId, pendingQuoteKey(quote))}
          >
            <X size={13} aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}

function ComposerAttachmentChip() {
  const status = useAttachment((a) => a.status?.type);
  const type = useAttachment((a) => a.type);
  // Image attachments show a THUMBNAIL preview (the user pasted an image and
  // wants to SEE it, not a generic file chip). The pending attachment carries
  // the File; an object URL renders it locally with zero upload wait, revoked
  // on unmount to avoid a leak.
  const file = useAttachment(
    (a) => (a as { file?: File }).file ?? null,
  );
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    if (type !== "image" || !file) {
      setPreviewUrl(null);
      return;
    }
    const u = URL.createObjectURL(file);
    setPreviewUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [type, file]);
  // The chip shows the selected file + filename; the live upload PROGRESS (which
  // runs in adapter.send() on send, the slow part for a big file) is surfaced
  // separately by <UploadProgress> (a % bar) so this chip stays simple. Only a
  // genuine failure ("incomplete") surfaces a state here, so an upload error is
  // never silent.
  const failed = status === "incomplete";
  // A routed large-paste chip announces ITSELF: a one-shot shimmer on mount
  // replaces the former success toast (the chip appearing IS the confirmation).
  const pasted = file !== null && isPastedFile(file);
  // Eye = full-size preview of the PENDING attachment (read the File locally,
  // zero upload): text renders in a scrollable <pre>, an image full-size. Lets
  // the user VERIFY a routed paste's content before sending (user request).
  const [viewOpen, setViewOpen] = useState(false);
  const [viewText, setViewText] = useState<string | null>(null);
  // Latest File this (index-keyed, reusable) chip renders — the staleness guard
  // for the async preview read.
  const fileRef = useRef<File | null>(null);
  fileRef.current = file;
  const isTextLike =
    file !== null &&
    (file.type.startsWith("text/") ||
      /\.(txt|md|json|csv|log|xml|yaml|yml)$/i.test(file.name));
  const openView = () => {
    setViewOpen(true);
    // RESET before the read: assistant-ui keys attachment chips by index, so a
    // removal can reuse this chip for ANOTHER file — a stale viewText would
    // show the previous file's content while the new read is in flight (or
    // forever, if it fails) (codex P2).
    setViewText(null);
    if (isTextLike && file) {
      // A slow read racing a chip reuse (index-keyed) must not paint the OLD
      // file's content: apply the result only if the chip still shows the same
      // File (codex P2).
      const current = file;
      // Bounded preview: a multi-MB text in one <pre> freezes the renderer —
      // the eye is for VERIFYING content, not reading megabytes (codex P2).
      const PREVIEW_CAP = 200_000;
      void current
        .slice(0, PREVIEW_CAP)
        .text()
        .then((t) => {
          if (fileRef.current !== current) return;
          setViewText(
            current.size > PREVIEW_CAP
              ? t + "\n\n" + m.chat_attach_view_truncated()
              : t,
          );
        })
        .catch(() => {
          if (fileRef.current === current) setViewText(null);
        });
    }
  };
  return (
    <AttachmentPrimitive.Root
      className={`oc-attach${failed ? " oc-attach--error" : ""}${
        previewUrl && !failed ? " oc-attach--image" : ""
      }${pasted ? " oc-attach--flash" : ""}`}
      data-status={status}
    >
      {previewUrl && !failed ? (
        <img src={previewUrl} alt="" className="oc-attach__thumb" />
      ) : (
        <span className="oc-attach__icon" aria-hidden>
          {failed ? (
            <CircleAlert size={14} />
          ) : type === "image" ? (
            <ImageIcon size={14} />
          ) : (
            <Paperclip size={14} />
          )}
        </span>
      )}
      {previewUrl && !failed ? null : (
        <span className="oc-attach__name">
          <AttachmentPrimitive.Name />
        </span>
      )}
      {failed ? (
        <span className="oc-attach__state">{m.chat_attach_failed()}</span>
      ) : null}
      {!failed && (isTextLike || previewUrl) ? (
        <button
          type="button"
          className="oc-attach__view"
          aria-label={m.chat_attach_view()}
          title={m.chat_attach_view()}
          onClick={openView}
        >
          <Eye size={13} aria-hidden />
        </button>
      ) : null}
      <AttachmentPrimitive.Remove
        className="oc-attach__remove"
        aria-label={m.chat_attach_remove()}
      >
        <X size={13} aria-hidden />
      </AttachmentPrimitive.Remove>
      <Dialog open={viewOpen} onOpenChange={setViewOpen}>
        <DialogContent className="oc-attach__dialog">
          <DialogHeader>
            <DialogTitle className="oc-attach__dialog-title">
              {file?.name ?? m.chat_attach_view()}
            </DialogTitle>
          </DialogHeader>
          {previewUrl ? (
            <img src={previewUrl} alt="" className="oc-attach__dialog-img" />
          ) : viewText !== null ? (
            <pre className="oc-attach__dialog-text">{viewText}</pre>
          ) : (
            <p className="oc-attach__dialog-text">…</p>
          )}
        </DialogContent>
      </Dialog>
    </AttachmentPrimitive.Root>
  );
}

// Immediate attachment-upload feedback (the "see that it is processing" the user
// asked for, for the BIG-file case). Subscribes to the upload store so ONLY this
// row re-renders on each progress tick — appears the instant send starts, shows
// the % advancing, vanishes when the upload completes (then the optimistic echo
// + the thinking indicator take over).
function UploadProgress() {
  const snap = useSyncExternalStore(
    uploadProgressStore.subscribe,
    uploadProgressStore.getSnapshot,
  );
  if (!snap.active) return null;
  return (
    <div className="oc-upload" role="status" aria-live="polite">
      <div className="oc-upload__head">
        <LoaderCircle className="oc-upload__spin" size={14} aria-hidden />
        <span>
          {snap.count > 1
            ? m.chat_uploading_many({ count: snap.count, percent: snap.percent })
            : m.chat_uploading({ percent: snap.percent })}
        </span>
      </div>
      <div className="oc-upload__track" aria-hidden>
        <div className="oc-upload__bar" style={{ width: `${snap.percent}%` }} />
      </div>
    </div>
  );
}

// Send-while-busy button (mid-turn QUEUE). Reads the composer text reactively
// (enabled only when non-empty), queues it server-side via the QueueSendContext,
// then clears the composer. The queued user message echoes instantly (optimistic)
// and is dispatched when the chat frees up. `reason` only swaps the labels so the
// hold is attributed to the right cause: an in-flight TURN vs a running SUB-AGENT.
function QueueSendButton({ reason }: { reason: ComposerQueueReason }) {
  const queueSend = useContext(QueueSendContext);
  const composer = useComposerRuntime();
  const text = useComposer((c) => c.text);
  const hasText = text.trim().length > 0;
  const isSubagent = reason === "subagent";
  return (
    <button
      type="button"
      className="oc-composer__send"
      disabled={!hasText || queueSend === null}
      aria-label={
        isSubagent ? m.chat_queue_subagent_aria() : m.chat_queue_send_aria()
      }
      title={
        hasText
          ? isSubagent
            ? m.chat_queue_subagent_title()
            : m.chat_queue_send_title()
          : isSubagent
            ? m.chat_queue_hint_subagent()
            : m.chat_response_in_progress()
      }
      onClick={() => {
        if (queueSend === null) return;
        const t = composer.getState().text;
        if (t.trim() === "") return;
        void queueSend(t).then((ok) => {
          if (ok) composer.setText("");
        });
      }}
    >
      <ArrowUp size={18} aria-hidden />
    </button>
  );
}

// STOP button (shown beside the queue-send while a TURN is streaming): settles
// the reply instantly with what streamed so far and kills the gateway run so it
// stops burning tokens on an answer the user no longer wants. Not shown for the
// sub-agent hold (the parent turn is already finalized — nothing to stop).
function StopTurnButton() {
  const abortTurn = useContext(AbortTurnContext);
  if (abortTurn === null) return null;
  return (
    <button
      type="button"
      className="oc-composer__send oc-composer__stop"
      aria-label={m.chat_stop_aria()}
      title={m.chat_stop_title()}
      onClick={() => void abortTurn()}
    >
      <Square size={14} aria-hidden />
    </button>
  );
}

// MULTI-AGENT: inline per-turn agent selector for the composer action bar. Lets a
// user with more than one agent route the NEXT turn to a chosen specialist within
// the SAME conversation (the reply is then attributed to it) — from the first turn
// on. Reuses AgentPicker's pure helpers (filterAgents, orderComposerAgents) + the
// `.oc-agentlist` rows styling. Hidden for a single-agent user (nothing to choose).
/**
 * The composer's agent control: WHO the next message goes to — and, on a chat whose
 * agent is down, the way out of it (a pick to a healthy agent routes the turn there).
 *
 * It NEVER changes the conversation's primary: that is chosen in the conversation
 * panel only (chatAgents.setPrimaryAgent), where its consequences are stated.
 *
 * It is deliberately NOT disabled by `unavailable`: that is the very condition it
 * exists to resolve (production report, 2026-07-31 — a chat created on a down
 * gateway could only be deleted). `resolveAgentSelectorGate` owns that rule so it is
 * assertable without a DOM; here we only obey it.
 */
function ComposerAgentSelect({
  chatId,
  gate,
  onManage,
}: {
  chatId: ConvexId<"chats">;
  /** Resolved by the chat view — see resolveAgentSelectorGate. */
  gate: AgentSelectorGate;
  /** Open the conversation panel (agents / people), optionally straight into a
   *  picker. When given, this control is also the conversation's ENTRY POINT and
   *  renders even where picking an agent is not offered. */
  onManage?: (tab: ConversationTab, intent: ConversationIntent) => void;
}) {
  const routing = useChatRouting();
  // Who may manage this room (deduped with the runtime's own subscription).
  const room = useQuery(api.chatAgents.listChatAgents, {
    chatId: chatId as string,
  });
  const manages = room ? managesRoom(room.viewerRoomRole) : false;
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const [tab, setTab] = useState<"agents" | "people">("agents");
  // People tab: one field filters who is here AND finds whom to invite.
  const [pq, setPq] = useState("");
  const [inviteRole, setInviteRole] = useState<MemberRole>("member");
  // The role offered is bounded by the reader's standing in THIS room: the control
  // is reused across conversations, and a "manager" picked where one is the owner
  // must not ride into a room where one only manages (the server would refuse it).
  const offeredRoles = invitableRoles(room?.viewerRoomRole);
  const arrivalRole = arrivalRoleFor(inviteRole, room?.viewerRoomRole);
  // Who could JOIN (agents to add, people to invite) is folded until asked for:
  // see joinSectionOpen.
  const [othersUnfolded, setOthersUnfolded] = useState(false);
  const [inviteUnfolded, setInviteUnfolded] = useState(false);
  useEffect(() => {
    setInviteRole("member");
    setPq("");
    setOthersUnfolded(false);
    setInviteUnfolded(false);
  }, [chatId]);
  const invitable = useQuery(
    api.chatParticipants.listInvitable,
    manages && open && tab === "people" ? { chatId: chatId as string } : "skip",
  );
  const addMember = useMutation(api.chatParticipants.addMember);
  // Taking a person out, from the roster row itself — same speed as for an agent.
  const removeMember = useMutation(api.chatParticipants.removeMember);
  const removePerson = (p: { userId: Id<"users">; name: string }) => {
    void removeMember({ chatId: chatId as Id<"chats">, memberId: p.userId })
      .then(() => toast.success(m.room_removed({ name: p.name })))
      .catch(() => toast.error(m.participants_failed()));
  };
  // ADDING an agent, from the same control (removing one is the panel's): what the
  // reader may add — agents both they and the owner hold, not yet in the room.
  const addable = useQuery(
    api.chatAgents.listAddableAgents,
    manages && open && tab === "agents" ? { chatId: chatId as string } : "skip",
  );
  const addChatAgent = useMutation(api.chatAgents.addChatAgent);
  // …and TAKING ONE OUT, from the same list: call an agent in for a piece of work,
  // let it go once it is done, without opening the panel. No confirmation — speed is
  // the point, and adding it back is one click; the toast names what was removed.
  const removeChatAgent = useMutation(api.chatAgents.removeChatAgent);
  const removeFromRoom = (a: AgentRef & { displayName: string | null }) => {
    const name = a.displayName ?? a.agentId;
    void removeChatAgent({
      chatId: chatId as Id<"chats">,
      instanceName: a.instanceName,
      agentId: a.agentId,
    })
      .then((r) => {
        if (r.removed) toast.success(m.room_removed({ name }));
      })
      .catch(() => toast.error(m.conversation_failed()));
  };
  const addToRoom = (a: AgentRef) => {
    void addChatAgent({
      chatId: chatId as Id<"chats">,
      instanceName: a.instanceName,
      agentId: a.agentId,
    }).catch((err: unknown) => {
      const raw = err instanceof Error ? err.message : String(err);
      const limit = /chat_agents_limit:(\d+)/.exec(raw);
      toast.error(
        limit !== null
          ? m.conversation_agents_limit({ count: Number(limit[1]) })
          : isAgentPurgePending(err)
            ? m.agents_error_purge_pending()
            : m.conversation_agent_add_failed(),
      );
    });
  };
  const [q, setQ] = useState("");
  const members = useQuery(api.chatParticipants.listMembers, {
    chatId: chatId as Id<"chats">,
  });
  const composer = useComposerRuntime();
  const pool = routing?.pool ?? [];
  // ONE FLAT LIST (orderComposerAgents): the primary, the room's other agents, then
  // everything else by name — one divider at most, no per-instance headings to scan
  // past, and no technical detail: the model and the instance live in the
  // conversation panel. Only homonyms carry their instance (homonymAgentKeys).
  const roomAgents = routing?.roomAgents ?? [];
  // THE ROOM'S OWN ROSTER, not the routing: `routing.primary` is where the next
  // implicit turn RESOLVES (a fallback when the primary is gone), and the pool holds
  // only what the reader can address now. The list shows the room as it is — its
  // primary crowned, an agent the reader cannot reach kept as a disabled row.
  // Loaded with no primary (a new or legacy unbound chat) is NO primary — the
  // resolved fallback is not crowned as the room's. Only while the room is still
  // loading does the routing's answer stand in.
  const roomPrimary =
    room === undefined || room === null
      ? (routing?.primary ?? null)
      : room.primary
        ? { instanceName: room.primary.instanceName, agentId: room.primary.agentId }
        : null;
  const listed = useMemo(
    () => withRoomRoster(pool, room ? [room.primary, ...room.agents] : []),
    [pool, room],
  );
  const { room: roomRows, others: otherRows } = useMemo(
    () => orderComposerAgents(filterAgents(listed, q), roomPrimary, roomAgents),
    [listed, q, roomAgents, roomPrimary],
  );
  // Which names are borne by MORE THAN ONE agent here (the same display name can live
  // on two gateways): only those carry their instance, in the rows and in the
  // trigger's title — everywhere else the name alone reads unambiguously.
  const homonyms = useMemo(
    () => homonymAgentKeys([...listed, ...(addable ?? [])]),
    [listed, addable],
  );
  // An agent's identity is the PAIR instance/id. During a call the name shown is the
  // call's, which may be on an instance the READER has no agent on at all — the name
  // alone is then indistinguishable from their own agent of the same name (codex P3,
  // pass 6). So the instance is named whenever the name did not come from this
  // reader's pool.
  const showsForeignAgent =
    gate.onCall != null && !pool.some((a) => agentRefEquals(a, gate.onCall!));
  if (!routing || (gate.hidden && !onManage)) return null;
  // Picking an agent is offered at all (the gate) — the conversation actions are,
  // whenever `onManage` is given.
  const pickOffered = !gate.hidden;
  // WHETHER the control is offered. See resolveAgentSelectorGate: an unreachable
  // gateway never closes it — that is the state it exists to escape.
  const { disabled } = gate;
  // A pick ADDRESSES the agent in the message being written: its "@Name" token goes
  // into the composer, exactly as a person's does from the People tab — there is no
  // hidden selection. The agents a message is for are the ones it mentions (each
  // answers in turn); none mentioned = the primary. The primary is never changed
  // from here.
  const address = (a: AgentRef & { displayName: string | null }) => {
    const next = nameAgentInComposer(
      String(chatId),
      composer.getState().text,
      { instanceName: a.instanceName, agentId: a.agentId },
      mentionTokenFor(a.displayName ?? a.agentId),
    );
    if (next !== null) composer.setText(next);
  };
  // WHO ANSWERS a message that mentions no agent: the primary.
  // DURING A CALL the name is the CALL'S: another tab, or a participant, showed a
  // locked control naming the wrong agent while the call ran on someone else (codex
  // P2, pass 5). The control's whole job while it is closed is to say who is on the
  // line.
  const shown = gate.onCall ?? routing.primary;
  const display = findAgentDisplay(pool, shown);
  const addableKeys = new Set(
    (addable ?? []).map((a) => `${a.instanceName}\u0000${a.agentId}`),
  );
  // Addable agents the list does not show, narrowed by the search (see
  // addableOutsideList).
  const addTerm = q.trim().toLocaleLowerCase();
  const addMatches = addableOutsideList(listed, addable ?? [], q);
  const addOnly = addMatches.slice(0, 8);
  // What the section holds FOR THIS SEARCH (both lists are already narrowed by it),
  // before the display bound.
  const othersCount = otherRows.length + addMatches.length;
  const othersOpen = joinSectionOpen({
    unfolded: othersUnfolded,
    searching: addTerm !== "",
    hereCount: roomRows.length,
  });
  const renderItem = (a: (typeof pool)[number]) => {
    const homonym = homonyms.has(`${a.instanceName}\u0000${a.agentId}`);
    const canAdd = addableKeys.has(`${a.instanceName}\u0000${a.agentId}`);
    const canRemove = mayRemoveRoomAgent(room?.viewerRoomRole, a, roomPrimary, roomAgents);
    const row = (
      <button
        key={`${a.instanceName}/${a.agentId}`}
        type="button"
        role="option"
        className="oc-agentrow"
        disabled={a.state === "deleted" || disabled || !pickOffered}
        title={
          a.state === "deleted"
            ? m.agentpicker_agent_deleted_title()
            : m.room_agent_mention({ name: a.displayName ?? a.agentId })
        }
        onClick={() => {
          address(a);
          setOpen(false);
          setQ("");
        }}
      >
        {/* WHICH GATEWAY, at a glance: a room can mix OpenClaw and Hermes. */}
        <span className="oc-agentrow__glyph" title={a.kind === "hermes" ? "Hermes" : "OpenClaw"}>
          <GatewayMark kind={a.kind} size={16} />
        </span>
        <span className="oc-agentrow__text">
          <span className="oc-agentrow__name">
            {a.emoji ? `${a.emoji} ` : ""}
            {a.displayName ?? a.agentId}
            {agentRefEquals(a, roomPrimary) ? (
              <Crown
                size={12}
                className="oc-agentrow__primary"
                aria-label={m.conversation_primary_title()}
              >
                <title>{m.conversation_primary_title()}</title>
              </Crown>
            ) : null}
          </span>
          {homonym ? (
            <span className="oc-agentrow__meta">
              <span className="oc-agentrow__inst">{a.instanceName}</span>
            </span>
          ) : null}
        </span>
        {/* The same cue as a person's row: a click MENTIONS it in the message. */}
        <AtSign size={14} aria-hidden className="oc-agentrow__hover" />
      </button>
    );
    if (!canAdd && !canRemove) return row;
    const name = a.displayName ?? a.agentId;
    return (
      <div key={`${a.instanceName}/${a.agentId}`} className="oc-agentrow-wrap">
        {row}
        {canAdd ? (
          <button
            type="button"
            className="oc-agentrow__add"
            title={m.room_agent_add_title()}
            aria-label={m.room_agent_add_title()}
            onClick={() => addToRoom(a)}
          >
            <Plus size={14} aria-hidden />
          </button>
        ) : null}
        {canRemove ? (
          <button
            type="button"
            className="oc-agentrow__remove"
            title={m.room_remove_title({ name })}
            aria-label={m.room_remove_title({ name })}
            onClick={() => removeFromRoom(a)}
          >
            <X size={14} aria-hidden />
          </button>
        ) : null}
      </div>
    );
  };
  // WHO IS IN THE ROOM — agents (the primary and those added) and people (the
  // owner and the participants): the one number the control shows.
  const roomAgentCount = (roomPrimary ? 1 : 0) + roomAgents.length;
  const peopleCount = members?.length ?? 1;
  const countTitle = m.room_pill_title({
    agents: roomAgentCount,
    people: peopleCount,
    next: shown
      ? `${display?.displayName ?? shown.agentId}${
          (homonyms.has(`${shown.instanceName}\u0000${shown.agentId}`) || showsForeignAgent) &&
          shown
            ? ` (${shown.instanceName})`
            : ""
        }`
      : "—",
  });
  const agentsPane = (
    <>
      {(pickOffered && pool.length > 6) || manages ? (
        <div className="oc-agentlist__search">
          <Search size={14} aria-hidden />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={m.agentpicker_search_placeholder()}
            aria-label={m.agentpicker_search_aria_label()}
          />
        </div>
      ) : null}
      {disabled ? (
        <p className="oc-agentpicker__hint">
          {gate.reason === "call-active"
            ? m.chat_agent_select_call_hint()
            : m.chat_agent_select_readonly_hint()}
        </p>
      ) : null}
      <div className="oc-agentlist" role="listbox">
        {roomRows.map((a) => renderItem(a))}
        {roomRows.length > 0 && othersCount > 0 ? (
          <button
            type="button"
            className="oc-agentlist__divider oc-agentlist__toggle"
            aria-expanded={othersOpen}
            onClick={() => setOthersUnfolded(!othersOpen)}
          >
            <ChevronRight size={13} aria-hidden className="oc-agentlist__chev" />
            <span>{m.conversation_agents_others()}</span>
            <span className="oc-agentlist__togglecount">{othersCount}</span>
          </button>
        ) : null}
        {/* OUTSIDE the conversation: never a target — only ever ADDED (then chosen
            from the room above). An agent the reader may not add is shown, inert. */}
        {othersOpen ? (
          <>
            {otherRows.map((a) => {
              const key = `${a.instanceName}\u0000${a.agentId}`;
              const canAdd = addableKeys.has(key);
              return (
                <button
                  key={`other/${a.instanceName}/${a.agentId}`}
                  type="button"
                  className="oc-agentrow oc-agentrow--outside"
                  disabled={!canAdd}
                  onClick={() => addToRoom(a)}
                  title={canAdd ? m.room_agent_add_title() : m.room_agent_outside_title()}
                >
                  <span className="oc-agentrow__glyph">
                    <GatewayMark kind={a.kind} size={16} />
                  </span>
                  <span className="oc-agentrow__text">
                    <span className="oc-agentrow__name">
                      {a.emoji ? `${a.emoji} ` : ""}
                      {a.displayName ?? a.agentId}
                    </span>
                    {homonyms.has(key) ? (
                      <span className="oc-agentrow__meta">
                        <span className="oc-agentrow__inst">{a.instanceName}</span>
                      </span>
                    ) : null}
                  </span>
                  {canAdd ? <Plus size={14} aria-hidden className="oc-agentrow__hover" /> : null}
                </button>
              );
            })}
          </>
        ) : null}
        {othersOpen && addOnly.length > 0 ? (
          <>
            <div className="oc-agentlist__divider" role="presentation">
              {m.room_agent_add_divider()}
            </div>
            {addOnly.map((a) => (
              <button
                key={`add/${a.instanceName}/${a.agentId}`}
                type="button"
                className="oc-agentrow"
                onClick={() => addToRoom(a)}
                title={m.room_agent_add_title()}
              >
                <span className="oc-agentrow__glyph">
                  <GatewayMark kind={a.kind} size={16} />
                </span>
                <span className="oc-agentrow__text">
                  <span className="oc-agentrow__name">
                    {a.emoji ? `${a.emoji} ` : ""}
                    {a.displayName ?? a.agentId}
                  </span>
                  {homonyms.has(`${a.instanceName}\u0000${a.agentId}`) ? (
                    <span className="oc-agentrow__meta">
                      <span className="oc-agentrow__inst">{a.instanceName}</span>
                    </span>
                  ) : null}
                </span>
                <Plus size={14} aria-hidden className="oc-agentrow__hover" />
              </button>
            ))}
          </>
        ) : null}
      </div>
    </>
  );
  // PEOPLE: who is here, and in which role — a click NAMES them in the message
  // (the same mention the "@" button used to insert, now one gesture from the
  // roster). The writer themself is listed, not clickable: naming yourself
  // notifies nobody.
  const mention = (name: string, userId: Id<"users">) => {
    // Already named in this message: nothing to add (a second token would name
    // nobody — one mention per person per message).
    const next = nameInComposer(
      String(chatId),
      composer.getState().text,
      String(userId),
      mentionTokenFor(name),
    );
    if (next !== null) composer.setText(next);
    setOpen(false);
  };
  const term = pq.trim().toLocaleLowerCase();
  const presentRows = (members ?? []).filter(
    (p) => term === "" || p.name.toLocaleLowerCase().includes(term),
  );
  // INVITING, from the same field: typing a name that is not here offers them,
  // with the role they arrive with. Changing someone's role afterwards is the
  // conversation panel's (the chevron), where every option lives.
  // Offered as soon as the tab opens — typing narrows, it is not what reveals them.
  const inviteMatches = (invitable ?? []).filter(
    (p) =>
      p.name.toLocaleLowerCase().includes(term) ||
      (p.detail ?? "").toLocaleLowerCase().includes(term),
  );
  const inviteRows = inviteMatches.slice(0, 8);
  const inviteOpen = joinSectionOpen({
    unfolded: inviteUnfolded,
    searching: term !== "",
    hereCount: presentRows.filter((p) => !p.isSelf).length,
  });
  const invite = (p: { userId: Id<"users">; name: string }) => {
    void addMember({ chatId: chatId as Id<"chats">, memberId: p.userId, role: arrivalRole })
      .then(() => setPq(""))
      .catch((err: unknown) => {
        const raw = err instanceof Error ? err.message : String(err);
        const limit = /participants_limit:(\d+)/.exec(raw);
        toast.error(
          limit !== null
            ? m.participants_limit({ count: Number(limit[1]) })
            : m.participants_failed(),
        );
      });
  };
  const peoplePane = (
    <>
      <div className="oc-agentlist__search">
        <Search size={14} aria-hidden />
        <input
          value={pq}
          onChange={(e) => setPq(e.target.value)}
          placeholder={manages ? m.room_people_search_invite() : m.room_people_search()}
          aria-label={manages ? m.room_people_search_invite() : m.room_people_search()}
        />
      </div>
      <div className="oc-agentlist__caption">{m.room_people_caption()}</div>
      <div className="oc-agentlist" role="list">
        {presentRows.map((p) => {
          const row = (
            <button
              key={String(p.userId)}
              type="button"
              role="listitem"
              className="oc-agentrow oc-agentrow--person"
              disabled={p.isSelf}
              onClick={() => mention(p.name, p.userId)}
              title={p.isSelf ? undefined : m.room_people_mention({ name: p.name })}
            >
              <Avatar userId={String(p.userId)} name={p.name} />
              <span className="oc-agentrow__text">
                <span className="oc-agentrow__name">
                  {p.name}
                  {p.isSelf ? (
                    <span className="oc-agentrow__tag">{m.participants_you()}</span>
                  ) : null}
                </span>
                <span className="oc-agentrow__meta">
                  <RoleMark role={p.roomRole} />
                </span>
              </span>
              <AtSign size={14} aria-hidden className="oc-agentrow__hover" />
            </button>
          );
          // The server's rule (chatParticipants.removeMember), mirrored: never the
          // owner, never oneself, and a manager never removes another manager.
          if (!mayRemoveMember(room?.viewerRoomRole, p)) return row;
          return (
            <div key={String(p.userId)} className="oc-agentrow-wrap">
              {row}
              <button
                type="button"
                className="oc-agentrow__remove"
                title={m.room_remove_title({ name: p.name })}
                aria-label={m.room_remove_title({ name: p.name })}
                onClick={() => removePerson(p)}
              >
                <X size={14} aria-hidden />
              </button>
            </div>
          );
        })}
        {manages ? (
          <>
            <div className="oc-agentlist__divider oc-agentlist__divider--invite" role="presentation">
              <button
                type="button"
                className="oc-agentlist__toggle"
                aria-expanded={inviteOpen}
                onClick={() => setInviteUnfolded(!inviteOpen)}
              >
                <ChevronRight size={13} aria-hidden className="oc-agentlist__chev" />
                <span>{m.room_invite_divider()}</span>
                {invitable !== undefined && inviteMatches.length > 0 ? (
                  <span className="oc-agentlist__togglecount">{inviteMatches.length}</span>
                ) : null}
              </button>
              {inviteOpen ? (
                <label className="oc-invite-as">
                  <span>{m.conversation_invite_as()}</span>
                  <Select value={arrivalRole} onValueChange={(v) => setInviteRole(v as MemberRole)}>
                    <SelectTrigger size="sm" className="oc-invite-as__trigger">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {offeredRoles.map((r) => (
                        <SelectItem key={r} value={r}>
                          {roleTitle(r)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              ) : null}
            </div>
            {!inviteOpen ? null : invitable === undefined ? (
              <p className="oc-agentpicker__hint">{m.room_invite_searching()}</p>
            ) : inviteRows.length === 0 ? (
              <p className="oc-agentpicker__hint">{m.participants_nobody()}</p>
            ) : (
              inviteRows.map((p) => (
                <button
                  key={String(p.userId)}
                  type="button"
                  role="listitem"
                  className="oc-agentrow oc-agentrow--person"
                  onClick={() => invite(p)}
                  title={m.room_invite_as_title({ name: p.name, role: roleTitle(arrivalRole) })}
                >
                  <Avatar userId={String(p.userId)} name={p.name} />
                  <span className="oc-agentrow__text">
                    <span className="oc-agentrow__name">{p.name}</span>
                    {p.detail ? (
                      <span className="oc-agentrow__meta" title={p.detail}>
                        <span className="oc-agentrow__model">{p.detail}</span>
                      </span>
                    ) : null}
                  </span>
                  <UserPlus size={14} aria-hidden className="oc-agentrow__hover" />
                </button>
              ))
            )}
            {inviteOpen && inviteMatches.length > inviteRows.length ? (
              <p className="oc-agentpicker__hint">
                {m.room_invite_more({ count: inviteMatches.length - inviteRows.length })}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </>
  );
  return (
    <span className="oc-roompill">
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) {
            setQ("");
            setOthersUnfolded(false);
            setInviteUnfolded(false);
          }
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            className="oc-roompill__main"
            title={
              gate.reason === "call-active" ? m.chat_agent_select_call_hint() : countTitle
            }
            aria-label={countTitle}
          >
            <Users size={16} aria-hidden />
            <span className="oc-roompill__count">{roomAgentCount + peopleCount}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="oc-composer__agent-pop p-0">
          <div className="oc-roomtabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "agents"}
              className="oc-roomtabs__tab"
              onClick={() => setTab("agents")}
            >
              <Bot size={14} aria-hidden />
              {m.conversation_tab_agents()}
              <span className="oc-roomtabs__count">{roomAgentCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "people"}
              className="oc-roomtabs__tab"
              onClick={() => setTab("people")}
            >
              <Users size={14} aria-hidden />
              {m.conversation_tab_people()}
              <span className="oc-roomtabs__count">{peopleCount}</span>
            </button>
          </div>
          {tab === "agents" ? agentsPane : peoplePane}
        </PopoverContent>
      </Popover>
      {onManage ? (
        // THE CONVERSATION'S SETTINGS behind the chevron, like the Talk control's:
        // the left half is for choosing, the right half for configuring.
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              ref={settingsTriggerRef}
              type="button"
              className="oc-roompill__chev"
              title={m.room_pill_settings()}
              aria-label={m.room_pill_settings()}
              data-overflow="room-settings"
            >
              <ChevronDown size={13} aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="oc-roommenu"
            // The chevron may have gone into the composer's More menu meanwhile:
            // the focus then goes there, else to the field.
            returnFocus={() => {
              const { more, field } = composerAround(settingsTriggerRef.current);
              return [more, field];
            }}
          >
            <DropdownMenuItem onSelect={() => onManage("agents", null)}>
              <Settings2 aria-hidden />
              {m.conversation_manage()}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </span>
  );
}

/** A person's role in the room, as a glyph (the label rides the tooltip). */
function RoleMark({ role }: { role: "owner" | "manager" | "member" | "viewer" }) {
  const label =
    role === "owner"
      ? m.conversation_role_owner()
      : role === "manager"
        ? m.conversation_role_manager()
        : role === "viewer"
          ? m.conversation_role_viewer()
          : m.conversation_role_member();
  const Icon =
    role === "owner" ? Crown : role === "manager" ? ShieldCheck : role === "viewer" ? Eye : User;
  return (
    <span className="oc-rolemark" title={label}>
      <Icon size={13} aria-hidden />
      <span>{label}</span>
    </span>
  );
}


/** The composer's dictation controller — LIFTED state so the whole composer
 *  can morph while recording (grow, live-transcript ghost, hold/pin). The mic
 *  starts the browser SpeechRecognition engine; committed segments append to
 *  the composer text (a long spoken pause opens a new paragraph) and the
 *  in-flight hypothesis streams to a display-only ghost. "Hold" transfers
 *  ownership of the engine + text to the module store (dictationHold.ts) so
 *  the dictation survives navigating away — the global dock takes over. */
function useDictationController(opts: {
  chatId: string;
  chatTitle: string;
  voiceInput: boolean;
  rootRef: React.RefObject<HTMLFormElement | null>;
}) {
  const voice = useContext(VoiceConfigContext);
  const composer = useComposerRuntime();
  const toast = useToast();
  const [recording, setRecording] = useState(false);
  // Stopped but still settling its last words (0.103.1): the ghost stays shown, and a send
  // in this window still takes them and retires the session (inlineDictation.ts).
  const [finalizing, setFinalizing] = useState(false);
  const [interim, setInterim] = useState("");
  const handleRef = useRef<DictationHandle | null>(null);
  // The ACTIVE session's descriptor (engine handle + whether its ownership
  // moved to the pinned store): hold() flips boundToHold so the session's
  // natural onEnd still settles the dock's recording state.
  const activeSessionRef = useRef<InlineSession | null>(null);
  // The route component is REUSED across conversations (no per-chat key):
  // every callback reads the CURRENT chat through this ref, never a captured
  // one — a dictation started after navigating must never route to the
  // previous conversation (codex P1).
  const optsRef = useRef(opts);
  optsRef.current = opts;
  // The inline draft as inlineDictation.ts reads and writes it (the current chat, always).
  const hostRef = useRef<InlineHost>({
    chatId: () => optsRef.current.chatId,
    getText: () => composer.getState().text,
    setText: (t) => composer.setText(t),
  });
  const heldNow = useSyncExternalStore(subscribeHeldDictation, getHeldDictation);
  const heldHere = heldNow !== null && heldNow.targetChatId === opts.chatId;

  // Chat switch (same mounted component): stop a LOCAL engine (the pre-pin
  // behavior — leaving the conversation ends its dictation) and reset the
  // local mirrors so the next chat never inherits A's recording UI (codex P2).
  // The session is RETIRED and discarded (0.103.1): its trailing final and hypotheses
  // reach nothing — neither this chat on return nor the next one's draft.
  useEffect(() => {
    return () => {
      if (handleRef.current !== null && activeSessionRef.current !== null) {
        activeSessionRef.current.stale = true;
      }
      const live = activeSessionRef.current;
      if (live !== null && live.finalizing === true && !live.boundToHold) {
        // A session still finalizing is retired too: nothing it says reaches the next chat.
        live.stale = true;
        live.h?.discard();
      }
      handleRef.current?.discard();
      handleRef.current = null;
      setRecording(false);
      setFinalizing(false);
      setInterim("");
    };
  }, [opts.chatId]);

  // Follow the insertion point while dictating: the textarea grows up to its
  // (enlarged) cap, then scrolls — the user must always see what just landed.
  const followCaret = useCallback(() => {
    requestAnimationFrame(() => {
      const el = opts.rootRef.current?.querySelector<HTMLTextAreaElement>(
        ".oc-composer__input",
      );
      if (el) el.scrollTop = el.scrollHeight;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ref identity is stable
  }, []);

  const lang = resolveSpeechLang(voice.lang, getLocale());
  // Fresh refs for the pin snapshot (hold is a stable useCallback): the panel
  // is cross-chat, so it captures the ORIGIN's dictation language + voice gate.
  const langRef = useRef(lang);
  langRef.current = lang;
  const voiceInputRef = useRef(opts.voiceInput);
  voiceInputRef.current = opts.voiceInput;
  // Release THIS chat's hold from its composer, keeping the words in flight: the composer
  // already mirrors the held text, and the phrase the engine was still recognising joins
  // it once — the release drops the engine's late final (0.103.1).
  const releaseHereKeepingWords = useCallback(() => {
    const words = releaseHeldKeepingWords();
    if (words !== "") composer.setText(appendDictated(composer.getState().text, words, false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runtime identity is stable
  }, []);

  const stop = useCallback(() => {
    const heldState = getHeldDictation();
    if (heldState !== null && heldState.targetChatId === optsRef.current.chatId) {
      // Unpin AND stop: the composer on the target chat already mirrors the
      // text, so releasing here just retires the dock + engine. Another
      // conversation's hold is NOT ours to release (codex P1).
      releaseHereKeepingWords();
    }
    // The stopped session keeps settling its last words for its grace: a resume in that
    // window folds what it showed (retireForNewSession).
    const live = activeSessionRef.current;
    const local = handleRef.current !== null && live !== null && live.h === handleRef.current;
    if (local) {
      live.finalizing = true;
      live.recording = false;
    }
    handleRef.current?.stop();
    handleRef.current = null;
    setRecording(false);
    // The ghost stays while the engine settles: it is still part of what a send carries.
    if (local) setFinalizing(true);
    else setInterim("");
  }, []);

  const start = useCallback(() => {
    if (!dictationSupported()) {
      toast.error(m.chat_mic_error_unsupported());
      return;
    }
    // One live engine at a time: a pinned dictation still RECORDING for
    // another conversation owns the browser's recognizer — surface it
    // instead of silently killing it (codex P1).
    const heldState = getHeldDictation();
    if (
      heldState !== null &&
      heldState.targetChatId !== optsRef.current.chatId &&
      heldState.recording
    ) {
      toast.error(m.chat_mic_error_held_elsewhere());
      return;
    }
    // The ENGINE SESSION is bound to the chat it started on: after a pin the
    // user may navigate away while this very session keeps running — its
    // segments must keep flowing to the pinned target, never to whatever
    // conversation the reused route component now shows (codex P1).
    const startedChatId = optsRef.current.chatId;
    // Session-scoped guards: an OLD engine's async onEnd (e.g. stopped from
    // the dock) can fire AFTER a newer session started here — it must never
    // reset the newer session's state (codex P1). `boundToHold` marks a
    // session whose ownership moved to the pinned store.
    const session: InlineSession = {
      h: null,
      boundToHold: false,
      startedChatId,
      stale: false,
      recording: false,
    };
    // Starting a session retires the previous one: whatever it still says is dropped. A
    // local one the user had just stopped first gives the words it was finalizing to the
    // draft, once, in this same step (a pinned one: reattachHeldEngine does it for the hold).
    retirePreviousForStart(activeSessionRef.current, hostRef.current);
    activeSessionRef.current = session;
    setFinalizing(false);
    setInterim("");
    const h = startDictation({
      lang,
      onText: (t, meta) => {
        // A session whose ownership moved to a pin is STALE once a newer pin
        // (or dock re-arm) bumped the engine generation: its trailing final
        // must pollute NEITHER the new hold NOR the composer (codex re-review
        // P2 — targetChatId alone can't tell two pins of the same chat apart).
        if (session.holdGen !== undefined && session.holdGen !== currentEngineGen()) {
          return;
        }
        if (session.stale) return;
        // Route to the pinned store ONLY when the pin targets the chat this
        // SESSION started on: a leftover hold from another conversation must
        // never absorb a new dictation started here (codex P1).
        const heldState = getHeldDictation();
        if (heldState !== null && heldState.targetChatId === startedChatId) {
          appendHeldDictation(t, meta.paragraph);
          // Mirror into the composer ONLY while it still shows the session's
          // own chat: the runtime is REUSED across conversations, so writing
          // here from B would overwrite B's draft with A's dictation (codex
          // P1) — the resync effect restores the text on return instead.
          if (optsRef.current.chatId === startedChatId) {
            const nowHeld = getHeldDictation();
            if (nowHeld !== null) {
              composer.setText(nowHeld.text);
              followCaret();
            }
          }
          return;
        }
        // Local (un-pinned) path: only the live session, in its own chat, never a session
        // that belonged to a pin (inlineDictation.ts).
        if (inlineFinal(session, activeSessionRef.current, hostRef.current, t, meta.paragraph)) followCaret();
      },
      onInterim: (t) => {
        if (session.holdGen !== undefined && session.holdGen !== currentEngineGen()) {
          return;
        }
        if (session.stale) return;
        session.lastInterim = t;
        const heldState = getHeldDictation();
        if (heldState !== null && heldState.targetChatId === startedChatId) {
          setHeldInterim(t);
        }
        // The hypothesis shown under the composer — and merged by a send — is the LIVE
        // session's, in its own chat: never another conversation's (0.103.1).
        if (inlineHypothesisShown(session, activeSessionRef.current, hostRef.current)) setInterim(t);
      },
      onEnd: () => {
        session.finalizing = false;
        session.recording = false;
        session.ended = true;
        // Settle the detached recording ONLY for this session's generation: a
        // fast stop-then-resume from the dock bumps the generation, and this
        // stale terminal must not mark the newer engine as stopped (codex P2).
        if (session.boundToHold) markHeldEngineEnded(session.holdGen);
        // A retired session, or a NEWER local one owning the state: leave it alone.
        if (session.stale || (handleRef.current !== null && handleRef.current !== session.h)) {
          return;
        }
        handleRef.current = null;
        setRecording(false);
        setFinalizing(false);
        setInterim("");
      },
      onError: (code) => {
        if (session.boundToHold) markHeldEngineEnded(session.holdGen);
        if (session.stale || (handleRef.current !== null && handleRef.current !== session.h)) {
          return;
        }
        handleRef.current = null;
        setRecording(false);
        setFinalizing(false);
        setInterim("");
        if (code === "not-allowed" || code === "service-not-allowed") {
          toast.error(m.chat_mic_error_denied());
        } else if (code === DICTATION_ENGINE_GAVE_UP) {
          toast.error(m.chat_mic_error_engine_ended());
        } else if (code !== "no-speech" && code !== "aborted") {
          toast.error(m.chat_mic_error_generic({ code }));
        }
      },
    });
    if (h === null) {
      toast.error(m.chat_mic_error_unsupported());
      return;
    }
    session.h = h;
    const heldAfter = getHeldDictation();
    if (heldAfter !== null && heldAfter.targetChatId === startedChatId) {
      // RESUMING a pinned dictation: the store re-takes ownership of the new
      // engine so the dock keeps a truthful stop control (codex P2).
      session.boundToHold = true;
      reattachHeldEngine(() => h.stop());
      // Capture the generation AFTER the reattach bump: this session's later
      // terminal only settles the store while it is still current (codex P2).
      session.holdGen = currentEngineGen();
      setRecording(true);
      return;
    }
    handleRef.current = h;
    session.recording = true;
    setRecording(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runtime identity is stable
  }, [lang, toast]);

  const hold = useCallback(() => {
    // Pin the CURRENT composer — dictation OR manual: the detached panel keeps
    // it editable/sendable across navigation. A live engine (if any) moves to
    // the store; a manual pin carries just the text.
    // The detached panel carries ONLY text: refuse a pin that would strand
    // attachments in the (hidden) inline runtime — they would ride an invisible
    // send or leak onto the next message (codex P1). Also refuse while an
    // addAttachment is IN FLIGHT (attachmentAddInFlight, wrapping the shared
    // adapter): the file lands AFTER this guard, so a pin during that async
    // window — native picker, file paste, doc viewer alike — would still leak it
    // (codex re-review P1).
    if (
      composer.getState().attachments.length > 0 ||
      attachmentAddInFlight()
    ) {
      toast.error(m.chat_pin_has_attachments());
      return;
    }
    const h = handleRef.current;
    // The live session's hypothesis moves WITH its engine (0.103.1): restoring or sending
    // from the panel before the next voice result must still carry it.
    const liveSession = activeSessionRef.current;
    // A session the user stopped and that is still finalizing does not move: its shown
    // words join the pinned text now, and it is retired (inlineDictation.ts).
    if (h === null && sessionOwnsWords(liveSession)) takeComposerForSend(liveSession, hostRef.current);
    const pinned = holdDictation({
      targetChatId: optsRef.current.chatId,
      targetLabel: optsRef.current.chatTitle,
      text: composer.getState().text,
      interim:
        h !== null && liveSession !== null && liveSession.h === h && !liveSession.stale
          ? (liveSession.lastInterim ?? "")
          : "",
      voiceEnabled: voiceInputRef.current,
      voiceLang: langRef.current,
      recording: h !== null,
      ...(h !== null ? { stop: () => h.stop() } : {}),
    });
    if (!pinned) return; // another hold exists — never overwrite its draft
    if (h !== null && activeSessionRef.current?.h === h) {
      // The session's ownership moved to the store: its natural onEnd must
      // settle the detached recording state (markHeldEngineEnded). Capture the
      // generation AFTER holdDictation bumped it, so a later stop-then-resume
      // from the dock isn't cancelled by this session's stale terminal (P2).
      activeSessionRef.current.boundToHold = true;
      activeSessionRef.current.holdGen = currentEngineGen();
    }
    // Ownership moved to the store: this component no longer stops the engine
    // (the WHOLE point of the pin). Local mirrors reset — the held-here view
    // (store-driven) takes over; a later navigation must not carry A's
    // recording UI into B (codex P2).
    handleRef.current = null;
    setRecording(false);
    setFinalizing(false);
    setInterim("");
    // The inline composer is now replaced by a note everywhere; clear the
    // (reused) runtime so a later release/abandon never resurfaces this text
    // — the draft lives in the store + floating panel from here on.
    composer.setText("");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runtime identity is stable
  }, [toast]);

  // SEND WHILE DICTATING (0.103.1): the message is what the composer SHOWS at the click —
  // the committed text plus the hypothesis still in flight (`visibleInterim`, the ghost
  // the reader sees). The session ends without delivering anything it still holds, so no
  // late segment lands in the next draft (or, through the reused runtime, another
  // chat's). The mic stays off afterwards: the next prompt starts a dictation on demand.
  const flushForSend = useCallback((): string => {
    // Only the LIVE local session's hypothesis joins the message (inlineDictation.ts).
    const visible = takeComposerForSend(activeSessionRef.current, hostRef.current);
    handleRef.current = null;
    setRecording(false);
    setFinalizing(false);
    setInterim("");
    return visible;
  }, []);

  // The composer reads ONE consolidated view: held-here state wins (its
  // engine belongs to the store but the morph/ghost must render here too).
  return {
    recording: recording || (heldHere && heldNow !== null && heldNow.recording),
    // The mic listens, or was just stopped and still settles: a send goes through
    // flushForSend so the words it shows ride it and the session is retired (0.103.1).
    ownsSend: (recording || finalizing) && !heldHere,
    interim: heldHere && heldNow !== null ? heldNow.interim : interim,
    held: heldHere,
    // Pin is offered whenever NO pin exists yet (one at a time). Available for
    // a manual draft too — not gated on an active dictation.
    canPin: heldNow === null,
    // A pin EXISTS (this chat's or another's): the inline composer yields to a
    // small note, and the SOLE composer becomes the floating detached panel.
    pinned: heldNow !== null,
    pinnedHere: heldHere,
    pinnedLabel: heldNow?.targetLabel ?? "",
    pinnedTargetChatId: heldNow?.targetChatId ?? null,
    // The detached panel's "send" defers the routed/queued send to THIS
    // composer (which owns routing) — surfaced so the Composer can perform it.
    pendingSend: heldHere ? (heldNow?.pendingSend ?? null) : null,
    // Monotonic id of the pending send: the effect keys off THIS (not the text)
    // so a retry is distinct from a StrictMode replay (codex re-review P1).
    pendingSendId: heldHere ? (heldNow?.pendingSendId ?? 0) : 0,
    // A non-destructive un-pin ("dock back"): THIS composer (the owner) absorbs
    // the text back into its inline runtime and releases the hold.
    pendingRestore: heldHere ? (heldNow?.pendingRestore ?? null) : null,
    start,
    stop,
    hold,
    flushForSend,
    releaseHereKeepingWords,
  };
}

function DictationButton({
  recording,
  onStart,
  onStop,
}: {
  recording: boolean;
  onStart: () => void;
  onStop: () => void;
}) {
  // User-defined toggle shortcut (profile-stored; null = none). It must work
  // even while the composer textarea has focus — dictation targets it.
  const me = useQuery(api.me.getMe, { host: APP_HOST });
  const dictationShortcut =
    ((me as { dictationShortcut?: Shortcut | null } | undefined | null)
      ?.dictationShortcut ?? null);
  const toggleRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!dictationShortcut) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (!matchesShortcut(e, dictationShortcut)) return;
      e.preventDefault();
      toggleRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dictationShortcut]);
  const shortcutHint = dictationShortcut
    ? ` (${shortcutLabel(dictationShortcut, isMac())})`
    : "";
  return (
    <button
      type="button"
      className={`oc-composer__icon${recording ? " oc-composer__icon--rec" : ""}`}
      data-overflow="mic"
      title={(recording ? m.chat_mic_stop() : m.chat_mic_start()) + shortcutHint}
      aria-label={recording ? m.chat_mic_stop() : m.chat_mic_start()}
      aria-pressed={recording}
      ref={(el) => {
        // The shortcut fires the SAME code path as a click — one behavior,
        // two triggers (no drift between them).
        toggleRef.current = () => el?.click();
      }}
      onClick={() => (recording ? onStop() : onStart())}
    >
      <Mic size={18} aria-hidden />
    </button>
  );
}

function Composer({
  chatId,
  chatTitle = "",
  showTools,
  onToggleTools,
  unavailable = false,
  agentGate,
  onTalkCallActiveChange,
  serverCallSessionId,
  subAgentBusy = false,
}: {
  chatId: ConvexId<"chats">;
  /** Display label for the held-dictation dock chip. */
  chatTitle?: string;
  showTools: boolean;
  onToggleTools: () => void;
  /** Bridge down: disable input + send so no un-sendable turn is persisted.
   *  MERGES two facts (gateway unreachable OR read-only chat) — deliberately, since
   *  every send-side control treats them alike. The agent selector does NOT: it
   *  takes `readOnly` separately, because which of the two it is decides whether
   *  changing agent can help. */
  unavailable?: boolean;
  /** The agent selector's verdict, resolved by the chat view from the UNMERGED facts
   *  (see resolveAgentSelectorGate) — deliberately not re-derived from `unavailable`,
   *  which merges "gateway down" with "read-only chat". */
  agentGate: AgentSelectorGate;
  /** Raised by TalkControl while a call is being set up or is live: the thread
   *  freezes the agent selector on it (the call is pinned to its agent). */
  onTalkCallActiveChange: (active: boolean) => void;
  /** Forwarded to TalkControl — see its prop. */
  serverCallSessionId: string | null;
  /** A sub-agent this chat spawned is still running: hold the next send (queue) and
   *  SHOW the hold, exactly like an in-flight turn. */
  subAgentBusy?: boolean;
}) {
  // Attachments affordance is capability-driven: OpenClaw advertises
  // `inboundAttachments`, Hermes does NOT (its API server takes no uploaded
  // files) — so the attach button HIDES itself on a Hermes chat with no
  // per-provider UI code (the multi-provider design's payoff). Defaults to
  // shown while capabilities load, so an OpenClaw chat never flickers.
  const {
    can: chatCan,
    loading: capsLoading,
    resolved: capsResolved,
  } = useInstanceCapabilities(chatId);
  // Hide the attach affordance ONLY on an EXPLICITLY resolved capability set
  // that lacks inboundAttachments (Hermes). While loading OR unresolved
  // (legacy bridge / missing snapshot during an upgrade) fail OPEN — a
  // long-standing OpenClaw affordance must not vanish on stale compat data
  // (codex P2); the bridge still rejects unsupported sends server-side.
  const attachmentsSupported =
    capsLoading || !capsResolved || chatCan("inboundAttachments");
  // Voice-input feature flag: resolved via the UI-preferences module (gated by
  // system enablement + the user's override). The mic only renders when true.
  const voiceInput = useUiPrefs().voiceInput;
  // Placeholder identity: WHO ANSWERS when the message mentions no agent — the
  // primary — falling back to the resolved chat identity (brand / single-agent name).
  const composerIdentity = useAssistantIdentity();
  const composerRouting = useChatRouting();
  // THE CONVERSATION PANEL, opened from the agent control (and the presence line):
  // which tab, and whether to go straight into a picker.
  const [convOpen, setConvOpen] = useState(false);
  const [convTab, setConvTab] = useState<ConversationTab>("agents");
  const [convIntent, setConvIntent] = useState<ConversationIntent>(null);
  const clearConvIntent = useCallback(() => setConvIntent(null), []);
  const openConversation = useCallback(
    (tab: ConversationTab, intent: ConversationIntent) => {
      setConvTab(tab);
      setConvIntent(intent);
      setConvOpen(true);
    },
    [],
  );
  // Where the next message goes (its first mentioned agent, else the primary): what
  // a voice call is opened on.
  const composerTarget = composerRouting?.nextTarget ?? null;
  const composerPrimary = composerRouting?.primary ?? null;
  // In a room of SEVERAL agents the placeholder says the answerer is the primary —
  // the rule a message that names nobody follows.
  const composerAmongSeveral = (composerRouting?.roomAgents.length ?? 0) > 0;
  const composerName =
    composerAmongSeveral && composerPrimary
      ? (findAgentDisplay(composerRouting?.pool ?? [], composerPrimary)
          ?.displayName ?? composerPrimary.agentId)
      : assistantDisplayName(composerIdentity);
  // Mid-turn QUEUE: while a turn is in flight OR a sub-agent runs, the chat is
  // BUSY — assistant-ui blocks its own Enter→send only for the in-flight turn, so
  // we intercept Enter HERE and queue for BOTH busy sources. When idle we do
  // nothing and assistant-ui handles Enter normally. `composerQueueState` is the
  // single, tested source of the send-vs-queue decision + the hold REASON.
  const isRunning = useThread((t) => t.isRunning);
  // TRANSCRIPT PROJECTION `on` (phase 3): a running sub-agent no longer holds a send
  // (the Control UI counts it for Stop only), and a send made while a turn runs goes
  // NOW in the chosen mode — only `queue` waits. Null = projection not on: the
  // historical queue applies unchanged.
  const followUp = useFollowUpState(chatId);
  const followUpOn = followUp !== null && chatCan("followUpModes");
  const queueMode = composerQueueState({
    turnRunning: isRunning,
    hasRunningSubAgent: followUpOn ? false : subAgentBusy,
  });
  const queued = queueMode.mode === "queue";
  const queueSend = useContext(QueueSendContext);
  const composerRuntime = useComposerRuntime();
  const convexClient = useConvex();
  // DICTATION mode (lifted): the whole composer morphs while recording —
  // enlarged growth cap, voice-accent ring, live-transcript ghost — and the
  // full-page focus mode is a user-requested toggle (Escape collapses).
  const composerRootRef = useRef<HTMLFormElement | null>(null);
  const composerNavigate = useNavigate();
  const dictation = useDictationController({
    chatId,
    // Dock chip label: the chat title when the caller provides one, else the
    // composer's target name (agent/brand) — always something human.
    chatTitle: chatTitle !== "" ? chatTitle : composerName,
    voiceInput,
    rootRef: composerRootRef,
  });
  const [composerExpanded, setComposerExpanded] = useState(false);
  // DEFERRED cross-chat send: the detached panel navigated here with a pending
  // send. Perform the routed/queued send THIS composer owns (the panel can't —
  // it lives outside any chat's routing), then release the hold. Reads the
  // text from the store (not the runtime) so it never races the mirror effect.
  const pendingSendId = dictation.pendingSendId;
  const pendingSendToast = useToast();
  // Idempotency key = the MONOTONIC send id (not the text): a StrictMode replay
  // repeats the same id (skip), while a retry of the same text carries a fresh
  // id (proceed + unlock) — the content-based token deadlocked the retry (codex
  // re-review P1).
  const sentSendRef = useRef<number>(0);
  useEffect(() => {
    if (pendingSendId === 0) return;
    if (sentSendRef.current === pendingSendId) return; // StrictMode replay
    sentSendRef.current = pendingSendId;
    // Snapshot the pin this send belongs to: a late resolve must only ever
    // touch THIS pin, never a replacement one (codex re-review P1).
    const heldNow = getHeldDictation();
    const text = heldNow?.pendingSend ?? "";
    const holdId = heldNow?.holdId ?? -1;
    clearHeldPendingSend();
    // The target can't accept a turn (bridge down / read-only): KEEP the
    // pinned draft — never persist a turn behind the unavailable lock (codex
    // P1). The text stays safe in the floating panel; the user retries later.
    if (unavailable) {
      endHeldSendingById(holdId);
      pendingSendToast.error(m.chat_composer_unavailable());
      return;
    }
    if (text.trim() === "") {
      releaseHeldDictationById(holdId);
      return;
    }
    if (queued && queueSend !== null) {
      // Defer the release until the queue ACCEPTS: a refused enqueue
      // (QUEUE_FULL / network error — queueSend already toasts the reason)
      // must keep the pinned draft alive so the user can retry (codex P1).
      void queueSend(text).then((ok) => {
        if (ok) {
          // Release + clear the runtime ONLY if THIS pin is still held: a
          // discarded + re-typed draft (or a replacement pin) must survive a
          // late success (codex re-review P1).
          if (getHeldDictation()?.holdId === holdId) {
            releaseHeldDictation();
            composerRuntime.setText("");
          }
        } else {
          endHeldSendingById(holdId);
        }
      });
    } else if (getHeldDictation()?.holdId === holdId) {
      releaseHeldDictation();
      composerRuntime.setText(text);
      composerRuntime.send();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once per send id
  }, [pendingSendId]);
  // A non-destructive un-pin ("dock back"): the OWNER composer absorbs the text
  // back into its inline runtime and releases the hold (codex P1 — the release
  // affordance was unreachable while a note replaced the composer).
  const pendingRestore = dictation.pendingRestore;
  useEffect(() => {
    if (pendingRestore === null) return;
    composerRuntime.setText(pendingRestore);
    clearHeldPendingRestore();
    releaseHeldDictation();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fire once per pending
  }, [pendingRestore]);
  useEffect(() => {
    if (!composerExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setComposerExpanded(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [composerExpanded]);
  // Publish the composer's capabilities to the right-panel document viewer
  // ("use in prompt"): ref-carried so the panel reads the LIVE composer state
  // at click time without re-render coupling.
  const promptBridgeRef = useContext(PromptBridgeContext);
  useEffect(() => {
    if (promptBridgeRef === null) return;
    promptBridgeRef.current = {
      // QUEUED follow-ups are text-only (their attachments would silently
      // not ride) — the viewer then falls back to the inline block, which
      // DOES travel with a queued send (codex P1). A PINNED composer is also
      // text-only: an attachment would strand on the hidden runtime and ride
      // an invisible detached send — same P1, other path (codex re-review).
      canAttach: attachmentsSupported && !queued && !dictation.pinned,
      // NOT marked as pasted: an edited document is a real user file, and
      // the "pasted" origin would hide it in Settings › Files (codex P2).
      // The paste-attach counter holds SEND while the async size-policy
      // checks run — an immediate Enter must never send without the
      // document it just claimed to include (codex P2).
      attachFile: (file: File) => {
        // Hard guard (defense in depth): never attach while pinned, whatever
        // the viewer believes about canAttach.
        if (dictation.pinned) return Promise.resolve();
        setPasteAttachCount((n) => n + 1);
        return composerRuntime
          .addAttachment(file)
          .then(() => {
            // The chip appearing IS the visible confirmation (a success
            // toast covered the panel's own button — user report); the
            // sr-only region announces it for non-visual users
            // (clear-then-set so repeats re-announce).
            setPasteAnnouncement("");
            requestAnimationFrame(() =>
              setPasteAnnouncement(m.docviewer_prompt_attached()),
            );
          })
          .finally(() => setPasteAttachCount((n) => Math.max(0, n - 1)));
      },
      insertText: (text: string) => {
        const st = composerRuntime.getState();
        composerRuntime.setText(st.text + text);
        setPasteAnnouncement("");
        requestAnimationFrame(() =>
          setPasteAnnouncement(m.docviewer_prompt_inlined()),
        );
      },
    };
    return () => {
      promptBridgeRef.current = null;
    };
  }, [
    promptBridgeRef,
    attachmentsSupported,
    queued,
    composerRuntime,
    dictation.pinned,
  ]);
  // Large-paste routing: a big pasted text becomes a FILE attachment instead
  // of inlining into the prompt (a single paste could overflow the agent's
  // context before compaction ran — live 2026-07-04). The attachment pipeline
  // (upload chip, size policy derived from the gateway, shared-fs/inline
  // transport) takes over; the composer text stays untouched.
  const pasteSeq = useRef(1);
  const pasteToast = useToast();
  // True while a routed paste's attachment is being ADDED (the adapter runs
  // async size-policy checks before it lands in the composer state): submit is
  // held so an immediate Enter can never send the message WITHOUT its pasted
  // file (codex P2).
  const [pasteAttachCount, setPasteAttachCount] = useState(0);
  // SR-only announcement of a routed paste (visually silent — codex P2 a11y).
  const [pasteAnnouncement, setPasteAnnouncement] = useState("");
  const pasteAttaching = pasteAttachCount > 0;
  const onInputPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // A clipboard carrying FILES (e.g. an image + text from an office app) is
    // the built-in handler's job — preventDefault here would silently drop
    // those files (codex P2). Only pure-text pastes are routed.
    if ((e.clipboardData?.files?.length ?? 0) > 0) return;
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (!text) return;
    // CROSS-CONVERSATION REFERENCE: pasting a copied chat reference attaches
    // that conversation's markdown export instead of raw text. Resolution is
    // server-side and silent — an unrecognized candidate falls back to a
    // plain text paste (setText below), so a random 30-char token costs one
    // no-op query, never a lost paste.
    const reference = parseChatReferenceCandidate(text);
    if (reference !== null && attachmentsSupported && !queued) {
      e.preventDefault();
      // Snapshot the paste POSITION: an unrecognized candidate falls back to
      // a plain-text paste, which must land where the caret was (replacing
      // the selection) — not appended at the end (codex P2). If the draft
      // changed while the query ran, append to the CURRENT text instead so
      // typed characters are never overwritten.
      const target = e.currentTarget;
      const selStart = target.selectionStart ?? null;
      const selEnd = target.selectionEnd ?? null;
      const textAtPaste = composerRuntime.getState().text;
      // Reproduce the native paste (caret position / selection replacement)
      // when the reference does NOT become an attachment — unknown reference
      // AND failures alike (a network error after preventDefault must not
      // eat the paste — codex P2).
      const insertPastedText = () => {
        const st = composerRuntime.getState();
        if (st.text === textAtPaste && selStart !== null && selEnd !== null) {
          composerRuntime.setText(
            textAtPaste.slice(0, selStart) + text + textAtPaste.slice(selEnd),
          );
        } else {
          composerRuntime.setText(st.text + text);
        }
      };
      setPasteAttachCount((n) => n + 1);
      void convexClient
        .query(api.chatExport.exportByReference, { reference })
        .then((res) => {
          const exported = res as {
            filename: string;
            markdown: string;
          } | null;
          if (exported === null) {
            insertPastedText();
            return;
          }
          const file = new File([exported.markdown], exported.filename, {
            type: "text/markdown; charset=utf-8",
          });
          markPastedFile(file);
          return composerRuntime.addAttachment(file).then(() => {
            setPasteAnnouncement("");
            requestAnimationFrame(() =>
              setPasteAnnouncement(m.chat_reference_attached()),
            );
          });
        })
        .catch(() => {
          insertPastedText();
          pasteToast.error(m.chat_reference_attach_failed());
        })
        .finally(() => setPasteAttachCount((n) => Math.max(0, n - 1)));
      return;
    }
    const route = routePaste(text, pasteSeq.current);
    if (route.kind !== "file") return;
    // Instance without attachment support (Hermes): let the paste land as
    // PLAIN TEXT in the input — never mint an attachment the bridge would
    // reject with ATTACHMENT_REJECTED (codex P2; the attach button is already
    // hidden on these instances).
    if (!attachmentsSupported) return;
    e.preventDefault();
    if (queued) {
      // A queued follow-up is TEXT-ONLY (the attach button is already disabled
      // in this mode) — refuse loudly instead of creating an attachment that
      // would silently NOT ride along (codex P2). The clipboard is untouched.
      pasteToast.error(m.chat_paste_queue_blocked());
      return;
    }
    pasteSeq.current += 1;
    const file = new File([text], route.filename ?? "texte-colle.txt", {
      type: "text/plain; charset=utf-8",
    });
    markPastedFile(file);
    // COUNTER (not a boolean): two rapid pastes overlap their async policy
    // checks; the first settle must not re-enable send while the second is
    // still adding (codex P2).
    setPasteAttachCount((n) => n + 1);
    void composerRuntime
      .addAttachment(file)
      .then(() => {
        // No VISIBLE success toast (user feedback 2026-07-05): the chip
        // appearing + its mount shimmer IS the confirmation. But the paste was
        // preventDefault-ed out of the textarea, so a NON-VISUAL user needs the
        // announcement — an sr-only live region replaces the toast (codex P2).
        // CLEAR-then-set: two same-size pastes produce the SAME string, and an
        // unchanged live-region node re-announces nothing — the empty frame in
        // between makes every paste announce (codex P3).
        setPasteAnnouncement("");
        requestAnimationFrame(() =>
          setPasteAnnouncement(
            m.chat_paste_as_file({ lines: String(route.lines) }),
          ),
        );
      })
      .catch((err) => {
        // NEVER fall back to inlining (a paste too big for the ATTACHMENT cap
        // inlined into the prompt would be the original context blow-up, worse
        // — codex P2). The adapter already toasts its reject reason; the
        // content is still in the user's clipboard, nothing is lost.
        console.error("[paste] attachment routing failed:", err);
        pasteToast.error(m.chat_paste_attach_failed());
      })
      .finally(() => setPasteAttachCount((n) => Math.max(0, n - 1)));
  };
  // A busy chat takes the follow-up through the queue (text only). Projection `on`: the
  // primary action, or its alternate (queue <-> steer) with a modifier, as the Control UI's
  // composer does.
  const queueComposerText = (t: string, alternate: boolean) => {
    if (queueSend === null || t.trim() === "") return;
    const primary = followUpOn
      ? primaryFollowUp(followUp?.preference ?? null, followUp?.serverMode ?? null)
      : null;
    const mode =
      primary === null ? undefined : alternate ? alternateFollowUp(primary) : primary.mode;
    void queueSend(
      t,
      primary === null ? undefined : { ...(mode ? { mode } : {}), immediate: mode !== "queue" },
    ).then((ok) => {
      if (ok) composerRuntime.setText("");
    });
  };
  // SEND WHILE DICTATING (0.103.1): every send path (the button, Enter) takes the text the
  // composer shows — committed text plus the in-flight hypothesis — ends the dictation,
  // then sends exactly as a normal send would.
  const composerText = useComposer((c) => c.text);
  const composerHasFiles = useComposer((c) => c.attachments.length > 0);
  const dictationSendable =
    (canSendWhileDictating(composerText, dictation.interim) || (composerHasFiles && !queued)) &&
    !pasteAttaching;
  const sendWhileDictating = (alternate: boolean) => {
    if (unavailable || pasteAttaching) return;
    const t = dictation.flushForSend();
    if (queued) {
      queueComposerText(t, alternate);
      return;
    }
    if (t.trim() === "" && composerRuntime.getState().attachments.length === 0) return;
    composerRuntime.send();
  };
  const onInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Hold submit while a routed paste's attachment is still being added.
    if (pasteAttaching && e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    if (dictation.ownsSend) {
      e.preventDefault();
      e.stopPropagation();
      sendWhileDictating(e.metaKey || e.ctrlKey);
      return;
    }
    if (!queued || queueSend === null) return;
    e.preventDefault();
    e.stopPropagation();
    queueComposerText(composerRuntime.getState().text, e.metaKey || e.ctrlKey);
  };
  // While dictating, ONE send control stands for whichever the composer shows (send, queue
  // or follow-up): enabled whenever something is visible — a hypothesis alone counts.
  const dictationSendButton =
    dictation.ownsSend ? (
      <button
        type="button"
        className="oc-composer__send"
        aria-label={m.chat_send()}
        disabled={!dictationSendable || (queued && queueSend === null)}
        onClick={() => sendWhileDictating(false)}
      >
        <ArrowUp size={18} aria-hidden />
      </button>
    ) : null;
  // THE ACTION BAR'S MEASURED FIT. Each control that may leave the bar says so with
  // `data-overflow`; the bar tries every level (composerFit.ts) on an off-screen
  // clone of itself and keeps the most detailed one whose width fits. What leaves
  // goes to the "More" menu, so it is moved, never crushed: at 360 px with dictation
  // and Talk on, "+" used to be 0 px wide and the agent pill 2 px.
  const coarsePointer = useCoarsePointer();
  const [talkPresence, setTalkPresence] = useState<TalkPresence>({
    settings: false,
    start: false,
  });
  const [permVisible, setPermVisible] = useState(false);
  const movable = movableControls({
    hold: dictation.canPin || dictation.held,
    expand: true,
    talkSettings: talkPresence.settings,
    perm: permVisible,
    tools: !composerExpanded,
    // The agent pill renders (with its settings chevron) wherever there is routing.
    roomSettings: composerRouting != null,
    talkStart: talkPresence.start,
    mic: voiceInput,
    recording: dictation.recording,
  });
  const movableKey = movable.join(" ");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the joined list
  const fitLevels = useMemo(() => composerFitLevels(movable), [movableKey]);
  const barRef = useRef<HTMLDivElement | null>(null);
  const fitIndex = useFitLevel(
    () => {
      const bar = barRef.current;
      if (!bar) return null;
      const available = bar.getBoundingClientRect().width;
      if (!(available > 0)) return null;
      // The most compact level needs no measure: it is what remains.
      const required = measureCloneWidths(
        bar,
        fitLevels.slice(0, -1).map((level) => (clone: HTMLElement) => {
          for (const [name, value] of Object.entries(fitAttributes(level))) {
            clone.setAttribute(name, value);
          }
        }),
        "oc-composer__bar--measure",
      );
      return { available, required };
    },
    () => [barRef.current],
    [fitLevels, coarsePointer, composerExpanded],
  );
  const fit = levelAt(fitLevels, fitIndex);
  const moved = new Set(fit.moved);
  const [moreOpen, setMoreOpen] = useState(false);
  const [talkSettingsSlot, setTalkSettingsSlot] = useState<HTMLDivElement | null>(null);
  const [talkStartSlot, setTalkStartSlot] = useState<HTMLDivElement | null>(null);
  // Nothing left to show: the menu closes rather than stay open, empty.
  useEffect(() => {
    if (fit.moved.length === 0) setMoreOpen(false);
  }, [fit.moved.length]);
  // The full-page header's close: its label goes before it wraps onto two lines
  // (it did at 360 px), measured like the bar. The button keeps its name.
  const expheadRef = useRef<HTMLDivElement | null>(null);
  const expheadLevel = useFitLevel(
    () => {
      const head = expheadRef.current;
      if (!head) return null;
      const available = head.getBoundingClientRect().width;
      if (!(available > 0)) return null;
      const required = measureCloneWidths(
        head,
        [(clone: HTMLElement) => clone.setAttribute("data-labels", "on")],
        "oc-composer__exphead--measure",
      );
      return { available, required };
    },
    () => [expheadRef.current],
    [composerExpanded, coarsePointer],
  );
  const multiAgentRoom =
    composerRouting?.perTurnRouting === true ||
    (composerRouting?.roomAgents?.length ?? 0) > 0;
  // Unified composer card (per the design reference): the input sits ON TOP, with
  // a single action bar BELOW it — attach (+) and the tools toggle on the left,
  // the circular send (or stop while running) on the right. The CARD owns the
  // border + focus ring (`:focus-within`), so focusing the textarea never shifts
  // layout. (Voice/dictation mic intentionally omitted until the talk.* phase —
  // a non-functional control would mislead.)
  // Focus mode = the SAME composer, portaled to <body>. A portal preserves
  // React context (the assistant-ui runtime, all providers) while escaping the
  // chat pane's containing block / overflow — inline `position: fixed` was
  // clipped to an invisible sliver (the "just a blur" bug). Compact mode stays
  // inline in the thread.
  const composerTree = (
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    <>
    {composerExpanded ? (
      // Focus-mode backdrop: dims the page and dismisses on click, so the
      // expanded composer always has an obvious way out even beyond its own
      // close button.
      <button
        type="button"
        className="oc-composer__backdrop"
        aria-label={m.chat_composer_collapse()}
        onClick={() => setComposerExpanded(false)}
      />
    ) : null}
    <ComposerPrimitive.Root
      ref={composerRootRef}
      className={`oc-composer${unavailable ? " oc-composer--disabled" : ""}${
        dictation.recording ? " oc-composer--dictation" : ""
      }${composerExpanded ? " oc-composer--expanded" : ""}`}
    >
      {/* ONE REGION for everything but the action bar (lot 13): the header, the
          people, the quote, the attachments, the progress, the field and the
          dictation preview. In the full-page prompt it is the part that gives way
          — it shrinks to nothing and scrolls — so the bar below it is never cut,
          whatever else the panel holds. Inline, it lays out nothing of its own
          (`display: contents`). */}
      <div className="oc-composer__body">
        {composerExpanded ? (
          // Expanded header: a title + an ALWAYS-visible close (the action bar
          // stays reachable too, but this guarantees an exit at the top).
          <div
            className="oc-composer__exphead"
            ref={expheadRef}
            data-labels={expheadLevel === 0 ? "on" : "off"}
          >
            <span className="oc-composer__exptitle">
              {m.chat_composer_expand_title()}
            </span>
            <button
              type="button"
              className="oc-composer__expclose"
              title={m.chat_composer_collapse()}
              aria-label={m.chat_composer_collapse()}
              onClick={() => setComposerExpanded(false)}
            >
              <Minimize2 size={15} aria-hidden />
              <span className="oc-composer__expclose-label">{m.chat_composer_collapse()}</span>
            </button>
          </div>
        ) : null}
        {/* WHO ELSE IS HERE — a group conversation names its people where the
            message is written, not on a button. Opens the people tab. */}
        {chatId ? (
          <RoomPresence
            chatId={chatId as Id<"chats">}
            onOpen={() => openConversation("people", null)}
          />
        ) : null}
        {chatId ? (
          <ConversationPanel
            chatId={chatId as Id<"chats">}
            routing={composerRouting}
            open={convOpen}
            onOpenChange={setConvOpen}
            tab={convTab}
            onTabChange={setConvTab}
            intent={convIntent}
            onIntentDone={clearConvIntent}
          />
        ) : null}
        <QuoteChip chatId={chatId} />
        {/* WRAPPER, deliberately. `ComposerPrimitive.Attachments` renders a bare
            fragment — no element of its own — so every chip became a direct child
            of the composer, which is a COLUMN flex: ten images stacked ten rows
            high and pushed the textarea off screen. The row below lays them out
            horizontally, wraps, and caps its own height rather than growing for
            ever. `:empty` hides it so it costs no gap when nothing is attached. */}
        <div className="oc-attachrow">
          <ComposerPrimitive.Attachments
            components={{ Attachment: ComposerAttachmentChip }}
          />
        </div>
        {/* SR-only routed-paste confirmation: the paste never lands in the
            textarea, so without this a non-visual user cannot tell it became an
            attachment (the visible cue is the chip's mount shimmer). */}
        <span className="oc-sr-only" role="status" aria-live="polite">
          {pasteAnnouncement}
        </span>
        <UploadProgress />
        {/* Content fidelity: disable the browser/OS conventions that MUTATE typed
            text (autocorrect, auto-capitalize, autocomplete) so a word is sent
            exactly as typed — never silently swapped at submit. `data-gramm`
            disables Grammarly. spellCheck stays ON (it underlines, it does NOT
            mutate). NB: no third-party extension is 100% controllable — the
            per-message "Source" view is the real, convention-free guarantee.
            One exception, on a coarse pointer only (Olivier's arbitration): the
            sentence's first letter is capitalized, as every phone keyboard does —
            it changes no word. Autocorrect stays off everywhere. */}
        <ComposerPrimitive.Input
          className="oc-composer__input"
          placeholder={
            unavailable
              ? m.chat_composer_unavailable()
              : // WHO ANSWERS with no mention (the primary, else brand/identity) —
                // never a hardcoded provider: OpenClaw is one gateway among others
                // (Hermes upcoming), not the product the user writes to.
                composerAmongSeveral
                ? m.chat_composer_placeholder_primary({ name: composerName })
                : m.chat_composer_placeholder({ name: composerName })
          }
          // A finger's tap (opening a chat from the drawer, a run starting) must
          // not raise the keyboard over half the thread: under a coarse pointer the
          // composer is never focused for the reader (lot 8, G14).
          autoFocus={composerAutoFocus(coarsePointer)}
          unstable_focusOnRunStart={composerAutoFocus(coarsePointer)}
          unstable_focusOnScrollToBottom={composerAutoFocus(coarsePointer)}
          unstable_focusOnThreadSwitched={composerAutoFocus(coarsePointer)}
          rows={1}
          disabled={unavailable}
          onKeyDownCapture={onInputKeyDown}
          onPaste={onInputPaste}
          autoCorrect="off"
          autoCapitalize={coarsePointer ? "sentences" : "off"}
          autoComplete="off"
          data-gramm="false"
          data-gramm_editor="false"
          data-enable-grammarly="false"
        />
        {(dictation.recording || dictation.ownsSend) && dictation.interim !== "" ? (
          // The engine's in-flight hypothesis — display-only ghost under the
          // caret area, replaced on every event, cleared when it commits.
          <div className="oc-composer__interim" aria-hidden>
            <span className="oc-composer__interim-dot" />
            {/* Its own element: the preview's spacing is its content's, so that given
                way it costs the card nothing (lot 29). */}
            <span className="oc-composer__interim-text">{dictation.interim}</span>
          </div>
        ) : null}
      </div>
      {/* No in-composer status. Anything tied to an AI response — processing,
          held-send, sub-agents — is anchored to THAT response in the thread (the
          run status + sub-agent cards), never accumulated in the neutral composer
          (a response with sub-agents, then a plain one, then another with
          sub-agents must each carry their own context where they belong). The
          held-send LOGIC stays (Enter queues while busy); only its hint is gone. */}
      <div className="oc-composer__bar" ref={barRef} {...fitAttributes(fit)}>
        <div className="oc-composer__group">
          {/* The QUEUE is TEXT-ONLY: while the chat is busy (in-flight turn OR a
              running sub-agent) the follow-up goes through queueSend (text only),
              so attaching here would be silently dropped. Disable the picker while
              queued (and when unavailable) so the affordance never lies. Including
              attachments in a queued send is a later phase. */}
          {/* "+" is a MENU: a file, an image (the same attachment pipeline and limits),
              and the knowledge sources the next agent searches (owner chooses,
              participants see). Self-hides when there is nothing to offer. */}
          <ComposerAddMenu
            chatId={chatId}
            routedAgent={
              composerTarget
                ? {
                    instanceName: composerTarget.instanceName,
                    agentId: composerTarget.agentId,
                  }
                : null
            }
            attachmentsSupported={attachmentsSupported}
            attachDisabled={queued || unavailable}
          />
          {/* NOT in focus mode. This toggle switches the THREAD between the clean
              and the analysis view (tool activity, model chip, context meter) —
              everything it changes is behind the focus panel's backdrop. It worked
              (aria-pressed flipped, the preference persisted) and looked broken,
              which is worse than absent: a control whose whole effect is covered is
              a control that lies. Focus mode is for writing a prompt; the thread's
              view is chosen from the thread. */}
          {composerExpanded ? null : (
            <button
              type="button"
              className={`oc-composer__tools${showTools ? " is-on" : ""}`}
              onClick={onToggleTools}
              aria-pressed={showTools}
              title={showTools ? m.chat_tools_hide() : m.chat_tools_show()}
              data-overflow="tools"
            >
              <SlidersHorizontal size={15} aria-hidden />
              {/* WRAPPED so the label alone can go when the bar is narrow. The
                  button keeps its `title` and `aria-pressed`, so hiding the text
                  costs the sighted reader an icon they already know and costs a
                  screen-reader user nothing at all. */}
              <span className="oc-composer__tools-label">{m.chat_tools()}</span>
            </button>
          )}
          {/* MULTI-AGENT: the room — a click on an agent mentions it (self-hides
              for a single-agent user; closed on a read-only chat or during a call). */}
          <ComposerAgentSelect
            chatId={chatId}
            gate={agentGate}
            onManage={openConversation}
          />
          {/* EXECUTION PERMISSIONS of the conversation, like the Control UI composer's
              picker: every reader sees the mode, only the owner changes it. Scoped to
              the agent the next message goes to ("Default (<its mode>)", Hermes). */}
          <PermissionModePicker
            chatId={chatId}
            routedAgent={
              composerTarget
                ? {
                    instanceName: composerTarget.instanceName,
                    agentId: composerTarget.agentId,
                  }
                : null
            }
            multiAgent={multiAgentRoom}
            onVisibleChange={setPermVisible}
          />

        </div>
        <div className="oc-composer__group">
          {/* What the bar could not keep (shown only when something moved). */}
          <ComposerMoreMenu
            open={moreOpen}
            onOpenChange={setMoreOpen}
            moved={moved}
            hold={{
              held: dictation.held,
              disabled: !dictation.canPin || pasteAttaching,
              onHold: dictation.hold,
              onRelease: dictation.releaseHereKeepingWords,
            }}
            expand={{
              expanded: composerExpanded,
              onToggle: () => setComposerExpanded((v) => !v),
            }}
            tools={{ shown: showTools, onToggle: onToggleTools }}
            onManageConversation={() => openConversation("agents", null)}
            onDictate={dictation.start}
            permission={
              moved.has("perm") ? (
                <PermissionModeSection
                  chatId={chatId}
                  routedAgent={
                    composerTarget
                      ? {
                          instanceName: composerTarget.instanceName,
                          agentId: composerTarget.agentId,
                        }
                      : null
                  }
                  multiAgent={multiAgentRoom}
                />
              ) : null
            }
            talkSettingsSlot={setTalkSettingsSlot}
            talkStartSlot={setTalkStartSlot}
          />
          {/* PIN / release: detach the composer as a floating panel that
              survives navigation (dictation OR manual). Persistent slot with a
              width transition so the mic + send slide smoothly (no jump). */}
          <span
            className={`oc-composer__voiceslot${
              dictation.canPin || dictation.held ? " is-shown" : ""
            }`}
            aria-hidden={!dictation.canPin && !dictation.held}
            data-overflow="hold"
          >
            {dictation.held ? (
              <button
                type="button"
                className="oc-composer__heldchip"
                title={m.chat_dictation_release()}
                aria-label={m.chat_dictation_release()}
                onClick={dictation.releaseHereKeepingWords}
              >
                <Pin size={12} aria-hidden />
                {m.chat_dictation_held()}
                <X size={11} aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className="oc-composer__icon oc-composer__hold"
                title={m.chat_composer_pin()}
                aria-label={m.chat_composer_pin()}
                onClick={dictation.hold}
                // `pasteAttaching`: the PINNED dock owns its own Send, which does not
                // read this composer's state — pinning mid-paste would carry the draft
                // to a surface where the hold does not apply (codex pass 2).
                disabled={!dictation.canPin || pasteAttaching}
                tabIndex={!dictation.canPin || pasteAttaching ? -1 : 0}
              >
                <Pin size={16} aria-hidden />
              </button>
            )}
          </span>
          <button
            type="button"
            className={`oc-composer__icon${composerExpanded ? " is-on" : ""}`}
            title={
              composerExpanded
                ? m.chat_composer_collapse()
                : m.chat_composer_expand()
            }
            aria-label={
              composerExpanded
                ? m.chat_composer_collapse()
                : m.chat_composer_expand()
            }
            aria-pressed={composerExpanded}
            onClick={() => setComposerExpanded((v) => !v)}
            data-overflow="expand"
          >
            {composerExpanded ? (
              <Minimize2 size={16} aria-hidden />
            ) : (
              <Maximize2 size={16} aria-hidden />
            )}
          </button>
          {voiceInput ? (
            <DictationButton
              recording={dictation.recording}
              onStart={dictation.start}
              onStop={dictation.stop}
            />
          ) : null}
          {/* Realtime voice — FAIL CLOSED (unlike attachments' fail-open): a
              talk button on a gateway without the surface would hard-fail at
              mint, so it only renders on an explicitly resolved capability. */}
          {/* ALWAYS mounted (per chat). Realtime voice is still FAIL CLOSED — the
              button renders only on an explicitly resolved `talk` capability — but
              that decision belongs INSIDE the control: the two conditions that
              withdraw it (the admin gate and the gateway capability) are reactive
              and can flip while a conversation is UP, and deciding HERE would
              unmount the control, whose unmount effect hangs the call up. Inside,
              the same answer only hides an IDLE button (hidesTalkControl).
              The composer's CURRENT target rides along: a user who addresses another
              agent and presses the button must talk to THAT agent, not to the one
              the thread last engaged. Authorized server-side. */}
          <TalkControl
            // REMOUNT per chat. This route component is REUSED across chats, so
            // without a key a call started in one conversation keeps its microphone
            // and its gateway session live under another's UI.
            key={chatId}
            chatId={chatId}
            onCallActiveChange={onTalkCallActiveChange}
            serverCallSessionId={serverCallSessionId}
            routedAgent={
              composerTarget
                ? {
                    instanceName: composerTarget.instanceName,
                    agentId: composerTarget.agentId,
                  }
                : null
            }
            onPresenceChange={setTalkPresence}
            more={{
              moved: { settings: moved.has("talk-settings"), start: moved.has("talk") },
              settingsSlot: talkSettingsSlot,
              startSlot: talkStartSlot,
              onDone: () => setMoreOpen(false),
            }}
          />
          {unavailable ? (
            // Greyed, non-clickable send: the bridge is down, so persisting a
            // turn would only produce an unanswerable message. STOP stays offered
            // while the chat is busy (0.102.1): a projected turn is no longer closed
            // on a clock, so an unreachable instance leaves it running — and the Stop
            // settles it in Convex whatever the bridge answers (bridge.dispatchAbort).
            <>
              {queueMode.mode === "queue" ? <StopTurnButton /> : null}
              <button
                type="button"
                className="oc-composer__send"
                disabled
                aria-label={m.chat_send_unavailable_aria()}
              >
                <ArrowUp size={18} aria-hidden />
              </button>
            </>
          ) : queueMode.mode === "queue" ? (
            /* The chat is BUSY — an in-flight turn OR a running sub-agent (the
               parent turn already finalized, but the bridge is one-turn-per
               -session). The follow-up is accepted NOW and serialized server-side
               (parked as a `queued` outbox row, auto-dispatched when the chat frees
               up). The button is enabled iff there's text; Enter also queues (see
               the Input's onKeyDown). `reason` only swaps the label. Driven by
               queueMode (NOT ThreadPrimitive.If running) so the sub-agent case —
               where the thread is NOT running — also shows the queue affordance. */
            <>
              {/* STOP IS OFFERED FOR THE WHOLE BRANCH, not just the streaming
                  turn. This is exactly the condition that says the chat is busy
                  — the same one that parks a follow-up — so anything that makes
                  the composer queue also makes it stoppable. It used to be
                  gated on `reason === "turn"`, which meant the button vanished
                  the moment a delegating parent settled: the work went on for
                  minutes, and the person who pressed Stop to SAVE TIME had
                  nothing left to press (user report 2026-08-03). */}
              <StopTurnButton />
              {dictationSendButton ?? (followUpOn ? (
                <FollowUpSendControl
                  chatId={chatId}
                  queueSend={
                    queueSend === null
                      ? null
                      : (t, mode) => queueSend(t, { ...(mode ? { mode } : {}), immediate: mode !== "queue" })
                  }
                />
              ) : (
                <QueueSendButton reason={queueMode.reason} />
              ))}
            </>
          ) : followUpOn && subAgentBusy ? (
            /* Projection `on`: a sub-agent works but nothing holds the send — Stop
               stays offered (the Control UI's `hasAbortableSessionRun`). */
            <>
              <StopTurnButton />
              {dictationSendButton ?? (
                <ComposerPrimitive.Send
                  className="oc-composer__send"
                  aria-label={m.chat_send()}
                  disabled={pasteAttaching}
                >
                  <ArrowUp size={18} aria-hidden />
                </ComposerPrimitive.Send>
              )}
            </>
          ) : (
            dictationSendButton ?? (
              <ComposerPrimitive.Send
                className="oc-composer__send"
                aria-label={m.chat_send()}
                disabled={pasteAttaching}
              >
                <ArrowUp size={18} aria-hidden />
              </ComposerPrimitive.Send>
            )
          )}
        </div>
      </div>
    </ComposerPrimitive.Root>
    </>
  );
  return (
    <>
      <ReadingBanner />
      {dictation.pinned ? (
        // A composer is PINNED (detached to the floating panel): NO inline
        // composer anywhere — a small note stands in its place, so the sole
        // composer is unmistakably the movable floating one. On the owner
        // chat the note is informational; elsewhere it links back to the
        // owner conversation.
        <div className="oc-composer__pinnednote" role="note">
          <Pin size={14} aria-hidden />
          {dictation.pinnedHere ? (
            <>
              <span>{m.composer_detached_here()}</span>
              <button
                type="button"
                className="oc-composer__pinnedgoto"
                onClick={() => requestHeldRestore()}
              >
                {m.composer_detached_recover()}
              </button>
            </>
          ) : (
            <>
              <span>
                {m.composer_detached_elsewhere({
                  chat: dictation.pinnedLabel || m.dictation_dock_title(),
                })}
              </span>
              {dictation.pinnedTargetChatId ? (
                <button
                  type="button"
                  className="oc-composer__pinnedgoto"
                  onClick={() => {
                    void composerNavigate({
                      to: "/chat/$chatId",
                      params: {
                        chatId: dictation.pinnedTargetChatId as string,
                      },
                    });
                  }}
                >
                  {m.composer_detached_goto()}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : composerExpanded ? (
        createPortal(composerTree, document.body)
      ) : (
        composerTree
      )}
    </>
  );
}
