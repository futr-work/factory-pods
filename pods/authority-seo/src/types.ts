export interface PodConfig {
  id: string;
  name: string;
  role: string;
  lob: string;
  capabilities: string[];
  hubUrl: string;
  /** Bearer credential for the Factory Hub gate (FACTORY_HUB_TOKEN). */
  hubToken?: string;
  apiKey?: string;
  port?: number;
  /** Base URL of the optional external audit service (AUDIT_SERVICE_URL). */
  auditServiceUrl?: string;
  /** Optional Workers service binding to that audit service. */
  auditServiceBinding?: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
}

export type TaskStatus = "pending" | "running" | "completed" | "failed";

export interface TaskRecord<TSpec = any, TResult = any> {
  id: number;
  taskId: string;
  topic: string;
  source: string;
  spec: TSpec;
  status: TaskStatus;
  result?: TResult;
  errorMessage?: string;
  createdAt: number;
  updatedAt: number;
}

export interface HandlerContext {
  podConfig: PodConfig;
  now: number;
  publishEvent: (topic: string, toPod: string, payload: any) => Promise<void>;
  auditServiceBinding?: { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
  env?: any;
}

export interface TaskHandler<TSpec = any, TResult = any> {
  name: string;
  canHandle(topic: string, spec: TSpec): boolean;
  handle(task: TaskRecord<TSpec>, context: HandlerContext): Promise<TResult>;
}

export type { TincanEnvelope } from "@futr-work/pod-kernel/tincan";
