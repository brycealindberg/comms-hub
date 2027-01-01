export {
  ADAPTER_TRANSPORTS,
  HUB_VERSION,
  isReservedEdgeId,
  createDefaultConfig,
  loadConfig,
  validateConfig,
  type AuthConfig,
  type CallsConfig,
  type ChannelConfig,
  type ClassificationConfig,
  type ClientConfig,
  type CloudflareAccessConfig,
  type CommsHubConfig,
  type CommsHubConfigInput,
  type ContractorAccessConfig,
  type ContractorAccessConfigInput,
  type ContractorPersonConfig,
  type ContractorThreadConfig,
  type DecisionConfig,
  type DeveloperEntryConfig,
  type DncEntryConfig,
  type MediaConfig,
  type PolicyConfig,
  type QuietHoursConfig,
  type RoutingRuleConfig,
  type ServerConfig,
} from "./config.ts";
export { createExtraAdapter } from "./channels/extraAdapters.ts";
export { QueueService } from "./queue/service.ts";
export { HubError } from "./errors.ts";
export {
  ACTION_DESCRIPTOR_VERSION,
  ACTION_KEY_DERIVATION_LABEL,
  DEFAULT_ACTION_TTL_SECONDS,
  MAX_ACTION_TTL_SECONDS,
  SIGNABLE_ACTIONS,
  createActionDescriptor,
  isSignableAction,
  resolveActionSecret,
  signActionDescriptor,
  verifyActionDescriptor,
  type ActionDescriptorPayload,
  type SignableAction,
} from "./actions/descriptor.ts";
export { ActionService, MAX_BATCH_ITEMS, MAX_SIGN_ITEMS } from "./actions/service.ts";
export {
  EventBroker,
  formatSseFrame,
  type EventListener,
  type EventSubscription,
  type PublishableHubEvent,
} from "./events/broker.ts";
export {
  MediaStore,
  normalizeMime,
  sanitizeFilename,
  type LoadedAttachment,
  type MediaStoreOptions,
  type SaveAttachmentInput,
} from "./media/store.ts";
export {
  INVISIBLE_UNICODE_RE,
  MONEY_RE,
  PolicyGate,
  computeDupKey,
  computeTextHash,
  normalizeForMatching,
  safeEqualHex,
  type ExtraPolicyCheck,
  type PolicyEvaluationInput,
  type PolicyGateOptions,
} from "./policy/gate.ts";
export { createContractorServer, type ContractorServerOptions } from "./server/contractorHttp.ts";
export {
  createHubServer,
  type CloudflareJwtVerifier,
  type HubServerHandle,
  type HubServerOptions,
} from "./server/http.ts";
export { shutDown } from "./server/shutdown.ts";
export {
  classifyThread,
  type ThreadClassificationInput,
  type ThreadClassificationResult,
} from "./store/classifier.ts";
export {
  SqliteStore,
  normalizeHandleForMatch,
  phoneLookupKeys,
  isRawHandleTitle,
  type GateAuditEntry,
  type IngestResult,
  type InsertOutboxInput,
  type InternalOutboxRecord,
  type StoredAttachmentRecord,
  type UpsertContactInput,
} from "./store/sqliteStore.ts";
export {
  actionOwner,
  actionPriority,
  evaluateDeterministicDecision,
  type DeterministicDecisionInput,
  type DeterministicDecisionResult,
} from "./decision/deterministic.ts";
export {
  HttpDecisionModelProvider,
  type DecisionModelInput,
  type DecisionModelOutput,
  type DecisionModelProvider,
} from "./decision/classifierModel.ts";
export { DecisionEngine, type DecisionEngineOptions } from "./decision/engine.ts";
export { CommsHub, customEdgeIdFor, type CommsHubOptions } from "./supervisor/hub.ts";

import { createDefaultConfig, type CommsHubConfigInput } from "./config.ts";
import { CommsHub, type CommsHubOptions } from "./supervisor/hub.ts";

export interface MemoryHubOptions
  extends Omit<CommsHubOptions, "config"> {
  readonly config?: CommsHubConfigInput;
}

export function createMemoryHub(opts: MemoryHubOptions = {}): CommsHub {
  const config = createDefaultConfig({
    ...opts.config,
    server: {
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      mediaDir: ":memory:",
      insecureTestMode: true,
      ...opts.config?.server,
    },
  });
  return new CommsHub({ ...opts, config });
}
