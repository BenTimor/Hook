/** The chat surface every Hook product can embed. */
export { Markdown } from "./Markdown";
export { CodeBlock } from "./CodeBlock";
export { highlight } from "./highlight";
export { openExternal } from "./open";
export { CompactionItem } from "./CompactionItem";
export { MessageItem } from "./MessageItem";
export { QuestionItem } from "./QuestionItem";
export type { QuestionItemProps } from "./QuestionItem";
// End-of-turn questions: the fenced `question` block inside an assistant message
// and the `Answers:` line the person sends back. Chat-only syntax.
export {
  QUESTION_FENCE,
  answerSummary,
  formatAnswersMessage,
  isAnswerGiven,
  isAnswersMessage,
  parseQuestionnaire,
  questionBlocksOf,
  splitQuestionBlocks,
  withAnswers,
} from "./chatQuestions";
export type { AnswerItem, DraftAnswerValue, QuestionPart } from "./chatQuestions";
export {
  clearQuestionDraft,
  composeOutgoing,
  draftAnsweredCount,
  draftAnswersText,
  draftItemKey,
  ensureQuestions,
  pruneDraft,
  questionDraftOf,
  restorePendingAnswers,
  setDraftAnswer,
  setDraftSkipped,
  takePendingAnswers,
} from "./questionDrafts";
export type { DraftItem, DraftQuestion, QuestionDraft, TakenAnswers } from "./questionDrafts";
export { Thread } from "./Thread";
export { WorkGroup, ReasoningStepView, ToolStepView } from "./WorkSteps";
export { buildBlocks, toolStepFromTranscript } from "./turns";
export { Composer, fileToDraftImage } from "./Composer";
export { JobsPanel } from "./JobsPanel";
export type { JobsPanelProps } from "./JobsPanel";
export { TurnStats, ContextMeter } from "./usage-ui";
export type { ContextMeterProps } from "./usage-ui";
export {
  contextLevel,
  contextPercent,
  contextTitle,
  exactCount,
  formatStreamTime,
  formatTps,
  shortTokens,
  tokensPerSecond,
  turnStatsTitle,
} from "./usage";
export type { ContextLevel } from "./usage";
export { ModelPicker, modelGroupsFrom, modelPrice } from "./ModelPicker";
export {
  DEFAULT_THINKING_LEVELS,
  ThinkingPicker,
} from "./ThinkingPicker";
export type { ThinkingPickerProps } from "./ThinkingPicker";
export { ModelProviders, providerHttpFailure } from "./ModelProviders";
export type {
  ModelProvider,
  ModelProviderInput,
  OpenRouterFlow,
  ProviderImportCandidate,
  ProviderSetupEvent,
} from "./ModelProviders";
export { PROVIDER_PRESETS, OPENROUTER_BASE_URL, presetForBase, presetForId } from "./providerCatalog";
export type { ProviderPreset } from "./providerCatalog";
export { startOpenRouterHeadless } from "./openrouter";
export { ProviderNeeded } from "./ProviderNeeded";
export {
  chatAvailable,
  hookModelsAvailable,
  onboardingEntry,
  onboardingSettings,
  onboardingSkipKey,
  providerSetupSkipped,
  rememberProviderSkip,
  connectedProvider,
} from "./onboarding";
export type { OnboardingState, ProviderCatalogue } from "./onboarding";
export type { ModelChoice, ModelGroup, ModelPickerProps } from "./ModelPicker";
export type { DockModels } from "./ChatDock";
export { ReportDialog } from "./ReportDialog";
export { REPORT_REASONS } from "./ReportDialog";
export { Lightbox, MessageImages } from "./images";
export type { ChatAttachment, LightboxProps, MessageImagesProps } from "./images";
export {
  BoardPreview,
  BrainstormPreview,
  DocumentPreview,
  RoadmapPreview,
  TaskPreview,
  WorkspacePreview,
  previewDirection,
  reportableFrom,
} from "./preview";
export { ReportContentDialog, DocumentExportDialog, PreviewQuickActions } from "./preview";
export type {
  DocumentExportRequest,
  DocumentExportResult,
} from "./preview";
export type {
  PreviewTarget,
  WorkspaceBoard,
  WorkspaceBrainstorm,
  WorkspaceBrainstormIdea,
  WorkspaceColumn,
  WorkspaceComment,
  WorkspaceDocument,
  WorkspaceMilestone,
  WorkspacePreviewBody,
  WorkspacePreviewKind,
  WorkspaceRoadmap,
  WorkspaceTask,
} from "./preview";
export { ChatDock } from "./ChatDock";
export { MachinesSection } from "./MachinesSection";
export type { Machine, MachinesSectionProps } from "./MachinesSection";
export {
  AboutSection,
  AccountSection,
  AnalyticsSettingsSection,
  CloudSyncSettings,
  CompactionSection,
  CreditsSection,
  ExtensionsSettingsSection,
  GeneralSettings,
  ImportHistorySection,
  MachinesSettingsSection,
  MemorySettingsSection,
  ProjectsFolderSection,
  UpdatesSection,
  providerDescription,
} from "./settings/sections";
export { SETTINGS_PAGE_IDS, settingsPages } from "./settings/pages";
export type { SettingsPageId } from "./settings/pages";
export type {
  CreditBalanceInfo,
  DevicesViewInfo,
  ExtensionsApi,
  ImportApi,
  ImportPreviewInfo,
  ImportProgressInfo,
  ImportSummaryInfo,
  InstalledExtensionInfo,
  MemoryApi,
  MemoryEntryInfo,
  MemoryViewInfo,
  SettingsAccountInfo,
  SettingsExtensionCommand,
  SettingsExtensionTool,
  SettingsProjectInfo,
  SettingsTrashedProjectInfo,
  UpdateInfoLike,
} from "./settings/types";
export { greeting } from "./greeting";
export type { MessageItemProps } from "./MessageItem";
export type { ThreadProps } from "./Thread";
export type {
  ReasoningStep,
  TextStep,
  ToolStep,
  WorkStep,
} from "./WorkSteps";
export type {
  AnswerBlock,
  AnswerPart,
  AnswerTextPart,
  AnswerWorkPart,
  CompactionBlock,
  MessageBlock,
  QuestionBlock,
  ThreadBlock,
} from "./turns";
export type { ComposerProps } from "./Composer";
export { RemoteChatDialog } from "./RemoteChatDialog";
export type {
  RemoteMachine,
  RemoteProjectOption,
} from "./RemoteChatDialog";
export type { ReportInput, ReportReason, TranscriptMessage } from "./ReportDialog";
export type {
  ChatTransport,
  DockChat,
  DockEvent,
  DockMeta,
  DockMessage,
  DockReport,
  DockRowsEvent,
  DockStopOutcome,
} from "./ChatDock";
export type {
  ChatCompaction,
  ChatMessage,
  ChatPath,
  ChatQuestion,
  ChatQuestionAnswer,
  ChatQuestionAnswers,
  ChatQuestionnaire,
  ChatQuestionOption,
  ChatToolCall,
  ChatUsage,
  ContextUsage,
  DraftImage,
  JobView,
  PathKind,
  SlashCommand,
  StreamStep,
  StreamTool,
} from "./types";
// The shell a chat product draws around the surface: the sidebar, its rows and
// the hero. The desktop window and Hook in a browser tab are the same product,
// so they build it from these and from `@hook/chat/window.css`.
export { AppRail, ChatList, ChatRow, Hero, groupChats } from "./shell";
export type {
  AppRailAction,
  AppRailProfile,
  AppRailProps,
  AppRailSpace,
  RowActions,
  ShellChat,
  ShellGroup,
  ShellHit,
  ShellSuggestion,
} from "./shell";
export { ProviderOnboarding } from "./ProviderOnboarding";
export { WebProviderOnboarding } from "./WebProviderOnboarding";
export { AnimatedChatSetup, ProviderSetupProgress } from "./ChatSetup";
export { ProviderRequired } from "./ProviderRequired";
export { ProviderNeeded as ProviderBanner } from "./ProviderNeeded";
