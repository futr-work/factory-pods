// @futr-work/pod-kernel: Canonical Task Packet v1 & deterministic task identity minting.
// Supports both tsk_<hex> and Zettelkasten zid (YYYYMMDDHHmm-<source>-<short8>[-N]) IDs.
// Never uses storage-internal auto-increment counters as cross-surface identity.
import { createHash } from "node:crypto";
import { z } from "zod";

export const TASK_PACKET_SCHEMA_VERSION = "task-packet.v1" as const;

export const TSK_ID_RE = /^tsk_[a-f0-9]{16,32}$/;
export const ZID_RE = /^[0-9]{12}-[a-z0-9][a-z0-9_-]{0,31}-[a-f0-9]{8}(?:-[2-9]|-[1-9][0-9]+)?$/;
export const TASK_ID_RE = /^(?:tsk_[a-f0-9]{16,32}|[0-9]{12}-[a-z0-9][a-z0-9_-]{0,31}-[a-f0-9]{8}(?:-[2-9]|-[1-9][0-9]+)?)$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const ZID_SOURCE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const ORIGIN_SURFACES = [
  "inbox", "voice", "chat", "cli", "github", "api", "webhook", "scheduler", "other",
] as const;

export const TASK_PACKET_STATUSES = [
  "captured", "classified", "queued", "running", "awaiting_approval", "completed", "failed", "cancelled",
] as const;

export const CLASSIFICATION_DECISIONS = ["work", "note", "escalate", "reject"] as const;
export const ISSUE_PROVIDERS = ["github", "gitlab", "linear", "jira", "other"] as const;
export const EVIDENCE_KINDS = [
  "receipt", "commit", "pr", "test", "artifact", "transcript", "handoff", "other",
] as const;

const IsoDateTimeSchema = z.string().datetime({ offset: true });

export const ClassificationReceiptSchema = z
  .object({
    receiptId: z.string().min(1).max(128),
    decision: z.enum(CLASSIFICATION_DECISIONS),
    digest: z.string().regex(SHA256_RE, "digest must be 64 lowercase hex characters"),
    classifiedAt: IsoDateTimeSchema,
  })
  .strict();

export const IssueLinkSchema = z
  .object({
    provider: z.enum(ISSUE_PROVIDERS),
    ref: z.string().min(1).max(200),
    url: z.string().url().max(512).optional(),
  })
  .strict();

export const HubNoteSchema = z
  .object({
    zid: z.string().regex(ZID_RE, "hubNote.zid must match YYYYMMDDHHmm-<source>-<short8>[-N]"),
    owner: z.string().min(1).max(128).optional(),
    contributors: z
      .array(z.string().min(1).max(128))
      .refine((items) => new Set(items).size === items.length, "contributors must be unique")
      .optional(),
    uri: z.string().min(1).max(512).optional(),
  })
  .strict();

export const EvidencePointerSchema = z
  .object({
    kind: z.enum(EVIDENCE_KINDS),
    ref: z.string().min(1).max(512),
    sha256: z.string().regex(SHA256_RE, "sha256 must be 64 lowercase hex characters").optional(),
    recordedAt: IsoDateTimeSchema,
  })
  .strict();

export const TaskPacketV1Schema = z
  .object({
    schemaVersion: z.literal(TASK_PACKET_SCHEMA_VERSION),
    taskId: z.string().regex(TASK_ID_RE, "taskId must be a deterministic tsk_<hex> or Zettelkasten zid"),
    zid: z.string().regex(ZID_RE, "zid must match YYYYMMDDHHmm-<source>-<short8>[-N]").optional(),
    scope: z.string().min(1).max(512),
    repo: z.string().regex(REPO_RE, "repo must match owner/name").max(200),
    host: z.string().min(1).max(128),
    originSurface: z.enum(ORIGIN_SURFACES),
    status: z.enum(TASK_PACKET_STATUSES),
    sourceCaptureId: z.string().min(1).max(256),
    classificationReceipt: ClassificationReceiptSchema.optional(),
    issueLink: IssueLinkSchema.optional(),
    hubNote: HubNoteSchema.optional(),
    evidence: z.array(EvidencePointerSchema),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    metadata: z.record(z.unknown()).optional(),
  })
  .strict()
  .refine(
    (packet) => Date.parse(packet.updatedAt) >= Date.parse(packet.createdAt),
    { message: "updatedAt must be greater than or equal to createdAt", path: ["updatedAt"] },
  )
  .refine(
    (packet) => packet.zid === undefined || !ZID_RE.test(packet.taskId) || packet.taskId === packet.zid,
    { message: "zid must match taskId when taskId is a zid", path: ["zid"] },
  );

export type OriginSurface = (typeof ORIGIN_SURFACES)[number];
export type TaskPacketStatus = (typeof TASK_PACKET_STATUSES)[number];
export type ClassificationReceipt = z.infer<typeof ClassificationReceiptSchema>;
export type IssueLink = z.infer<typeof IssueLinkSchema>;
export type HubNoteRef = z.infer<typeof HubNoteSchema>;
export type EvidencePointer = z.infer<typeof EvidencePointerSchema>;
export type TaskPacketV1 = z.infer<typeof TaskPacketV1Schema>;

const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[zZ]|[+-]\d{2}:\d{2})$/;

function normalizeUtcIso(raw: string | Date): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!ISO_TZ_RE.test(trimmed)) {
      throw new Error(`Timestamp must be ISO-8601 with explicit timezone offset: ${raw}`);
    }
    const date = new Date(trimmed);
    if (Number.isNaN(date.getTime())) {
      throw new Error(`Invalid UTC timestamp: ${raw}`);
    }
    return date.toISOString();
  }
  if (!(raw instanceof Date) || Number.isNaN(raw.getTime())) {
    throw new Error(`Invalid UTC timestamp: ${String(raw)}`);
  }
  return raw.toISOString();
}

function formatZidMinute(raw: string | Date): string {
  const iso = normalizeUtcIso(raw);
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

export interface MintTaskIdInput {
  originSurface: OriginSurface;
  sourceCaptureId: string;
  repo: string;
  createdAt: string | Date;
}

export function mintTaskId(input: MintTaskIdInput): string {
  if (!ORIGIN_SURFACES.includes(input.originSurface)) {
    throw new Error(`Unsupported originSurface: ${String(input.originSurface)}`);
  }
  const sourceCaptureId = input.sourceCaptureId.trim();
  if (!sourceCaptureId) {
    throw new Error("sourceCaptureId must be non-empty");
  }
  const repo = input.repo.trim();
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid repo identifier: ${repo}`);
  }
  const createdAt = normalizeUtcIso(input.createdAt);
  const canonical = JSON.stringify({
    createdAt,
    originSurface: input.originSurface,
    repo,
    sourceCaptureId,
  });
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return `tsk_${digest.slice(0, 16)}`;
}

export interface MintZidInput {
  createdAt: string | Date;
  source: string;
  contentHash: string;
  collisionIndex?: number;
}

export function mintZid(input: MintZidInput): string {
  const minute = formatZidMinute(input.createdAt);
  const source = input.source.trim().toLowerCase();
  if (!ZID_SOURCE_RE.test(source)) {
    throw new Error(`Invalid zid source: ${input.source}`);
  }
  const hash = input.contentHash.trim().toLowerCase();
  if (!SHA256_RE.test(hash)) {
    throw new Error("contentHash must be a 64-character SHA-256 hex digest");
  }
  const collisionIndex = input.collisionIndex ?? 1;
  if (!Number.isInteger(collisionIndex) || collisionIndex < 1) {
    throw new Error("collisionIndex must be a positive integer");
  }
  const base = `${minute}-${source}-${hash.slice(0, 8)}`;
  return collisionIndex === 1 ? base : `${base}-${collisionIndex}`;
}

export function resolveZidCollisions(
  items: ReadonlyArray<{ createdAt: string | Date; source: string; contentHash: string }>,
): Map<string, string> {
  const groups = new Map<string, Set<string>>();
  for (const item of items) {
    const minute = formatZidMinute(item.createdAt);
    const source = item.source.trim().toLowerCase();
    const hash = item.contentHash.trim().toLowerCase();
    if (!ZID_SOURCE_RE.test(source)) {
      throw new Error(`Invalid zid source: ${item.source}`);
    }
    if (!SHA256_RE.test(hash)) {
      throw new Error("contentHash must be a 64-character SHA-256 hex digest");
    }
    const base = `${minute}-${source}-${hash.slice(0, 8)}`;
    const bucket = groups.get(base) ?? new Set<string>();
    bucket.add(hash);
    groups.set(base, bucket);
  }

  const assigned = new Map<string, string>();
  for (const [base, hashes] of groups.entries()) {
    const sorted = [...hashes].sort();
    const [minute, ...rest] = base.split("-");
    const source = rest.slice(0, -1).join("-");
    sorted.forEach((fullHash, idx) => {
      const zid = idx === 0 ? base : `${base}-${idx + 1}`;
      assigned.set(`${minute}|${source}|${fullHash}`, zid);
    });
  }
  return assigned;
}

export interface CreateTaskPacketInput {
  scope: string;
  repo: string;
  host: string;
  originSurface: OriginSurface;
  status?: TaskPacketStatus;
  sourceCaptureId: string;
  createdAt: string | Date;
  updatedAt?: string | Date;
  idScheme?: "tsk" | "zid";
  contentHash?: string;
  collisionIndex?: number;
  taskId?: string;
  zid?: string;
  classificationReceipt?: ClassificationReceipt;
  issueLink?: IssueLink;
  hubNote?: HubNoteRef;
  evidence?: EvidencePointer[];
  metadata?: Record<string, unknown>;
}

export function createTaskPacket(input: CreateTaskPacketInput): TaskPacketV1 {
  const createdAt = normalizeUtcIso(input.createdAt);
  const updatedAt = input.updatedAt ? normalizeUtcIso(input.updatedAt) : createdAt;
  const computedZid =
    input.zid ??
    (input.contentHash
      ? mintZid({
          createdAt,
          source: input.originSurface,
          contentHash: input.contentHash,
          collisionIndex: input.collisionIndex,
        })
      : undefined);
  const scheme = input.idScheme ?? "tsk";
  if (scheme !== "tsk" && scheme !== "zid") {
    throw new Error(`Unsupported idScheme: ${String(scheme)}`);
  }
  const taskId =
    input.taskId ??
    (scheme === "zid"
      ? (() => {
          if (!computedZid) {
            throw new Error("idScheme 'zid' requires contentHash or explicit zid");
          }
          return computedZid;
        })()
      : mintTaskId({
          originSurface: input.originSurface,
          sourceCaptureId: input.sourceCaptureId,
          repo: input.repo,
          createdAt,
        }));

  const candidate: Record<string, unknown> = {
    schemaVersion: TASK_PACKET_SCHEMA_VERSION,
    taskId,
    scope: input.scope,
    repo: input.repo,
    host: input.host,
    originSurface: input.originSurface,
    status: input.status ?? "captured",
    sourceCaptureId: input.sourceCaptureId,
    evidence: input.evidence ?? [],
    createdAt,
    updatedAt,
  };
  if (computedZid !== undefined) candidate.zid = computedZid;
  if (input.classificationReceipt !== undefined) candidate.classificationReceipt = input.classificationReceipt;
  if (input.issueLink !== undefined) candidate.issueLink = input.issueLink;
  if (input.hubNote !== undefined) candidate.hubNote = input.hubNote;
  if (input.metadata !== undefined) candidate.metadata = input.metadata;

  return TaskPacketV1Schema.parse(candidate);
}

export interface TaskPacketValidationResult {
  valid: boolean;
  errors: string[];
  packet?: TaskPacketV1;
}

export function validateTaskPacket(value: unknown): TaskPacketValidationResult {
  const parsed = TaskPacketV1Schema.safeParse(value);
  if (!parsed.success) {
    return {
      valid: false,
      errors: parsed.error.issues.map((issue) => {
        const path = issue.path.length ? issue.path.join(".") : "<root>";
        return `${path}: ${issue.message}`;
      }),
    };
  }
  return {
    valid: true,
    errors: [],
    packet: parsed.data,
  };
}
