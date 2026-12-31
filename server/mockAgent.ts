import crypto from "node:crypto";
import type {
  AgentPhase,
  AgentStatus,
  AnswerPayload,
  MediaArtifact,
  OperationSummary,
  PendingInputItem,
  PendingSubmissionInfo,
  ResponseSnapshot,
} from "../shared/types.js";

export const MAX_MOCK_SESSIONS = 100;

export type MockScenario =
  | "image"
  | "waiting_for_input"
  | "multi_question"
  | "approval"
  | "multi_pending"
  | "expired_input"
  | "case_a"
  | "case_b"
  | "case_b_cross"
  | "case_c"
  | "case_c_reveal_pending";

export interface MockFaultState {
  caseATriggered?: boolean;
  caseBTriggered?: boolean;
  caseBCrossSourceInputId?: string;
  caseBRetryAllowed?: boolean;
  caseCTriggered?: boolean;
  caseCRevealTriggered?: boolean;
}

export interface MockSession {
  responseId: string;
  conversationId: string;
  prompt: string;
  scenario: MockScenario;
  status: AgentStatus;
  phase: AgentPhase;
  sequenceNumber: number;
  outputText: string;
  artifacts: MediaArtifact[];
  operations: OperationSummary[];
  pendingInputs: PendingInputItem[];
  pendingSubmission: PendingSubmissionInfo | null;
  error: { code: string; message: string } | null;
  terminal: boolean;
  waitingForInput: boolean;
  createdAt: number;
  updatedAt: number;
  fault: MockFaultState;
  subscribers: Set<() => void>;
}

export interface MockLayerBError {
  ok: false;
  httpStatus: number;
  code: string;
  message: string;
}

export interface MockAnswerSuccess {
  ok: true;
  snapshot: ResponseSnapshot;
  allowMockPendingRetry?: boolean;
}

export type MockAnswerResult = MockAnswerSuccess | MockLayerBError;

export interface MockAgentOptions {
  now?: () => number;
  tickDelayMs?: number;
  isLocked?: (responseId: string) => boolean;
  onTerminal?: (responseId: string, nowMs: number) => void;
  onEvict?: (responseId: string, nowMs: number) => void;
}

const mockSessions = new Map<string, MockSession>();
const activeTimers = new Set<ReturnType<typeof setTimeout>>();
const terminalListeners = new Set<(responseId: string, nowMs: number) => void>();
const evictListeners = new Set<(responseId: string, nowMs: number) => void>();
const lockCheckers = new Set<(responseId: string) => boolean>();

let mockNow: () => number = () => Date.now();
let mockTickDelayMs = 200;
let mockIsLocked: (responseId: string) => boolean = () => false;
let mockOnTerminal: ((responseId: string, nowMs: number) => void) | null = null;
let mockOnEvict: ((responseId: string, nowMs: number) => void) | null = null;

export function addMockTerminalListener(
  cb: (responseId: string, nowMs: number) => void
): () => void {
  terminalListeners.add(cb);
  return () => {
    terminalListeners.delete(cb);
  };
}

export function addMockEvictListener(
  cb: (responseId: string, nowMs: number) => void
): () => void {
  evictListeners.add(cb);
  return () => {
    evictListeners.delete(cb);
  };
}

export function addMockLockChecker(
  cb: (responseId: string) => boolean
): () => void {
  lockCheckers.add(cb);
  return () => {
    lockCheckers.delete(cb);
  };
}

function isSessionProtected(
  responseId: string,
  localIsLocked: (responseId: string) => boolean
): boolean {
  if (localIsLocked(responseId)) return true;
  for (const checker of lockCheckers) {
    if (checker(responseId)) return true;
  }
  return false;
}

function emitTerminal(responseId: string): void {
  const nowMs = mockNow();
  if (mockOnTerminal) {
    mockOnTerminal(responseId, nowMs);
  }
  for (const cb of terminalListeners) {
    cb(responseId, nowMs);
  }
}

function emitEvict(responseId: string): void {
  const nowMs = mockNow();
  if (mockOnEvict) {
    mockOnEvict(responseId, nowMs);
  }
  for (const cb of evictListeners) {
    cb(responseId, nowMs);
  }
}

export function configureMockAgent(opts: MockAgentOptions): void {
  if (opts.now) mockNow = opts.now;
  if (opts.tickDelayMs !== undefined) mockTickDelayMs = opts.tickDelayMs;
  if (opts.isLocked) mockIsLocked = opts.isLocked;
  if (opts.onTerminal !== undefined) mockOnTerminal = opts.onTerminal;
  if (opts.onEvict !== undefined) mockOnEvict = opts.onEvict;
}

export function clearMockTimers(): void {
  for (const timer of activeTimers) {
    clearTimeout(timer);
  }
  activeTimers.clear();
}

export function resetMockState(): void {
  clearMockTimers();
  for (const session of mockSessions.values()) {
    session.subscribers.clear();
  }
  mockSessions.clear();
}

function schedule(fn: () => void, ms: number): void {
  const timer = setTimeout(() => {
    activeTimers.delete(timer);
    fn();
  }, ms);
  activeTimers.add(timer);
}

/**
 * Generates a clearly-labeled inline SVG fixture image (never presented as real fal output).
 */
function buildMockSvgDataUrl(prompt: string): string {
  const safeLabel = prompt.replace(/[<>&"']/g, "").slice(0, 48);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#e7e9ee"/>
        <stop offset="100%" stop-color="#cfd5df"/>
      </linearGradient>
    </defs>
    <rect width="512" height="512" fill="url(#bg)"/>
    <rect x="206" y="210" width="100" height="120" rx="18" fill="#ffffff" stroke="#b9c0cc" stroke-width="3"/>
    <path d="M306 235 h26 a22 22 0 0 1 0 48 h-26" fill="none" stroke="#ffffff" stroke-width="16" stroke-linecap="round"/>
    <path d="M306 235 h26 a22 22 0 0 1 0 48 h-26" fill="none" stroke="#b9c0cc" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="256" cy="212" rx="48" ry="12" fill="#f3f4f6" stroke="#b9c0cc" stroke-width="2"/>
    <rect x="24" y="24" width="176" height="32" rx="16" fill="#18181b" fill-opacity="0.82"/>
    <text x="112" y="45" font-family="system-ui, sans-serif" font-size="13" font-weight="600" fill="#fbbf24" text-anchor="middle">MOCK FIXTURE PREVIEW</text>
    <text x="256" y="438" font-family="system-ui, sans-serif" font-size="14" fill="#374151" text-anchor="middle">${safeLabel}</text>
    <text x="256" y="464" font-family="system-ui, sans-serif" font-size="12" fill="#6b7280" text-anchor="middle">Not generated by fal (MOCK_AGENT=true)</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function cloneMockSnapshot(session: MockSession): ResponseSnapshot {
  return structuredClone({
    id: session.responseId,
    conversationId: session.conversationId,
    status: session.status,
    phase: session.phase,
    sequenceNumber: session.sequenceNumber,
    outputText: session.outputText,
    artifacts: session.artifacts,
    operations: session.operations,
    pendingInputs: session.pendingInputs,
    pendingSubmission: session.pendingSubmission,
    error: session.error,
    isMock: true,
    terminal: session.terminal,
    waitingForInput: session.waitingForInput,
  });
}

function notify(session: MockSession): void {
  for (const cb of session.subscribers) {
    cb();
  }
}

function bump(session: MockSession): void {
  session.sequenceNumber += 1;
  session.updatedAt = mockNow();
}

function evictOneMockSession(
  isLocked: (responseId: string) => boolean,
  onEvict?: (responseId: string, nowMs: number) => void
): boolean {
  // Priority 1: oldest unlocked terminal session.
  for (const [id, session] of mockSessions) {
    if (session.terminal && !isSessionProtected(id, isLocked)) {
      emitEvict(id);
      if (onEvict) onEvict(id, mockNow());
      session.subscribers.clear();
      mockSessions.delete(id);
      return true;
    }
  }
  // Priority 2: oldest unlocked non-terminal session.
  for (const [id, session] of mockSessions) {
    if (!isSessionProtected(id, isLocked)) {
      emitEvict(id);
      if (onEvict) onEvict(id, mockNow());
      session.subscribers.clear();
      mockSessions.delete(id);
      return true;
    }
  }
  return false;
}

function detectScenario(prompt: string): MockScenario {
  const lower = prompt.toLowerCase();
  if (lower.includes("multi-pending")) return "multi_pending";
  if (lower.includes("expired-input")) return "expired_input";
  if (lower.includes("multi-question") || lower.includes("multi-choice")) {
    return "multi_question";
  }
  if (lower.includes("approval")) return "approval";
  if (lower.includes("ambiguous") || lower.includes("clarify")) {
    return "waiting_for_input";
  }
  return "image";
}

function populateInitialPausedState(session: MockSession, nowMs: number): void {
  const id = session.responseId;
  session.status = "in_progress";
  session.phase = "waiting_for_input";
  session.waitingForInput = true;
  session.operations = [];

  if (session.scenario === "waiting_for_input") {
    session.outputText =
      "I need a quick detail before generating your image (mock fixture).";
    session.pendingInputs = [
      {
        id: `mock_inp_${id}`,
        kind: "clarification",
        status: "pending",
        prompt: "Which style would you prefer for this concept?",
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        questions: [
          {
            id: "style",
            text: "What aspect ratio and lighting mood should I use?",
            multiple: false,
            allowText: true,
            options: [
              { id: "square_soft", label: "Square, soft daylight" },
              { id: "wide_dramatic", label: "16:9, dramatic studio light" },
            ],
          },
        ],
      },
    ];
    return;
  }

  if (session.scenario === "multi_question") {
    session.outputText = "Please answer these details (mock fixture).";
    session.pendingInputs = [
      {
        id: `mock_inp_${id}`,
        kind: "clarification",
        status: "pending",
        prompt: "Select your creative direction",
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        questions: [
          {
            id: "moods",
            text: "Pick one or more lighting moods",
            multiple: true,
            allowText: true,
            options: [
              { id: "warm_hour", label: "Warm golden hour" },
              { id: "cool_studio", label: "Cool studio daylight" },
              { id: "high_contrast", label: "High contrast rim light" },
            ],
          },
          {
            id: "aspect",
            text: "Choose an aspect ratio",
            multiple: false,
            allowText: false,
            options: [
              { id: "1:1", label: "Square (1:1)" },
              { id: "16:9", label: "Landscape (16:9)" },
            ],
          },
        ],
      },
    ];
    return;
  }

  if (session.scenario === "approval") {
    session.outputText = "Please review this generation plan before running (mock fixture).";
    session.pendingInputs = [
      {
        id: `mock_appr_${id}`,
        kind: "approval",
        status: "pending",
        prompt: "Approve generating the planned studio image?",
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        target: { itemId: `plan_${id}`, revision: 1 },
        targetSummary: {
          itemId: `plan_${id}`,
          revision: 1,
          kind: "plan",
          label: "Studio mug photo generation plan",
          resolved: true,
        },
        acceptedAnswers: ["approve", "reject"],
      },
    ];
    return;
  }

  if (session.scenario === "multi_pending") {
    session.outputText = "Two inputs are waiting for your response (mock fixture).";
    session.pendingInputs = [
      {
        id: `mock_inp_a_${id}`,
        kind: "clarification",
        status: "pending",
        prompt: "First input: pick a subject mood",
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        questions: [
          {
            id: "subject_mood",
            text: "Preferred mood?",
            multiple: false,
            allowText: true,
            options: [
              { id: "minimal", label: "Minimalist" },
              { id: "editorial", label: "Editorial" },
            ],
          },
        ],
      },
      {
        id: `mock_inp_b_${id}`,
        kind: "approval",
        status: "pending",
        prompt: "Second input: approve proceeding once finalized",
        expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
        target: { itemId: `plan_${id}`, revision: 1 },
        targetSummary: {
          itemId: `plan_${id}`,
          revision: 1,
          kind: "plan",
          label: "Planned image generation",
          resolved: true,
        },
        acceptedAnswers: ["approve", "reject"],
      },
    ];
    return;
  }

  if (session.scenario === "expired_input") {
    session.outputText = "This prompt contains an expired pending input (mock fixture).";
    session.pendingInputs = [
      {
        id: `mock_inp_exp_${id}`,
        kind: "clarification",
        status: "pending",
        prompt: "Expired clarification",
        expiresAt: new Date(nowMs - 60_000).toISOString(),
        questions: [
          {
            id: "style",
            text: "Pick a style",
            multiple: false,
            allowText: true,
            options: [{ id: "clean", label: "Clean" }],
          },
        ],
      },
    ];
    return;
  }

  // Case A / B / C fixtures (created by internal helper createMockSessionWithScenario for tests)
  session.outputText = "Fault-injection fixture paused for input (mock fixture).";
  session.pendingInputs = [
    {
      id: `mock_inp_a_${id}`,
      kind: "clarification",
      status: "pending",
      prompt: "Confirm style for fault fixture",
      expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
      questions: [
        {
          id: "style",
          text: "Pick a style",
          multiple: false,
          allowText: true,
          options: [
            { id: "soft", label: "Soft daylight" },
            { id: "bold", label: "Bold studio" },
          ],
        },
      ],
    },
  ];
  if (session.scenario === "case_b_cross") {
    session.pendingInputs.push({
      id: `mock_inp_b_${id}`,
      kind: "approval",
      status: "pending",
      prompt: "Secondary target input B",
      expiresAt: new Date(nowMs + 30 * 60_000).toISOString(),
      target: { itemId: `plan_${id}`, revision: 1 },
      targetSummary: {
        itemId: `plan_${id}`,
        revision: 1,
        kind: "plan",
        label: "Secondary plan checkpoint",
        resolved: true,
      },
      acceptedAnswers: ["approve", "reject"],
    });
  }
}

function advanceSessionToCompleted(session: MockSession): void {
  if (session.terminal) return;
  const imageUrl = buildMockSvgDataUrl(session.prompt);
  session.status = "completed";
  session.phase = "finished";
  session.terminal = true;
  session.waitingForInput = false;
  session.outputText = `[MOCK MODE] Static fixture preview for: "${session.prompt}". Enable live mode with a server-side FAL_KEY to generate real media via the fal Agent SDK.`;
  session.artifacts = [
    {
      id: `mock_art_${session.responseId}`,
      kind: "media",
      mediaType: "image",
      files: [
        {
          role: "primary",
          url: imageUrl,
          mimeType: "image/svg+xml",
          urlExpiresAt: null,
        },
      ],
    },
  ];
  session.operations = [
    {
      id: `mock_op_${session.responseId}`,
      kind: "image_generation",
      name: "Mock image fixture",
      status: "completed",
    },
  ];
  bump(session);
  notify(session);
  emitTerminal(session.responseId);
}

function startMockGeneration(session: MockSession): void {
  session.status = "in_progress";
  session.phase = "running";
  session.waitingForInput = false;
  session.terminal = false;
  session.pendingSubmission = null;
  session.outputText = "Generating your mock fixture preview…";
  session.operations = [
    {
      id: `mock_op_${session.responseId}`,
      kind: "image_generation",
      name: "Mock image fixture",
      status: "in_progress",
      progressMessage: "Simulating generation step (MOCK_AGENT=true)",
    },
  ];
  bump(session);
  notify(session);

  schedule(() => {
    advanceSessionToCompleted(session);
  }, mockTickDelayMs);
}

export function createMockSession(
  prompt: string,
  conversationId?: string,
  overrideScenario?: MockScenario,
  isLockedFn: (responseId: string) => boolean = mockIsLocked,
  onEvictFn?: (responseId: string, nowMs: number) => void
): MockSession | null {
  while (mockSessions.size >= MAX_MOCK_SESSIONS) {
    if (!evictOneMockSession(isLockedFn, onEvictFn)) {
      return null; // All sessions locked -> fail closed with 503 capacity_exceeded
    }
  }

  const nowMs = mockNow();
  const responseId = `mock_resp_${crypto.randomUUID().slice(0, 8)}`;
  const resolvedConversationId =
    conversationId && conversationId.trim()
      ? conversationId.trim()
      : `mock_conv_${crypto.randomUUID().slice(0, 8)}`;
  const scenario = overrideScenario ?? detectScenario(prompt);

  const session: MockSession = {
    responseId,
    conversationId: resolvedConversationId,
    prompt,
    scenario,
    status: "queued",
    phase: "queued",
    sequenceNumber: 1,
    outputText: "",
    artifacts: [],
    operations: [],
    pendingInputs: [],
    pendingSubmission: null,
    error: null,
    terminal: false,
    waitingForInput: false,
    createdAt: nowMs,
    updatedAt: nowMs,
    fault: {},
    subscribers: new Set(),
  };

  mockSessions.set(responseId, session);

  // Schedule initial progression independently of SSE attachment/disconnect.
  schedule(() => {
    if (!mockSessions.has(responseId) || session.terminal) return;
    session.status = "in_progress";
    session.phase = "running";
    session.outputText =
      scenario === "image"
        ? "Planning your mock fixture preview…"
        : "Reviewing your request…";
    session.operations = [
      {
        id: `mock_op_${responseId}`,
        kind: "image_generation",
        name: "Mock image fixture",
        status: "in_progress",
        progressMessage: "Simulating generation step (MOCK_AGENT=true)",
      },
    ];
    bump(session);
    notify(session);

    schedule(() => {
      if (!mockSessions.has(responseId) || session.terminal) return;
      if (scenario === "image") {
        advanceSessionToCompleted(session);
      } else {
        populateInitialPausedState(session, mockNow());
        bump(session);
        notify(session);
      }
    }, mockTickDelayMs);
  }, Math.max(20, Math.floor(mockTickDelayMs / 2)));

  return session;
}

/** Test-only helper to inspect or pause a mock session immediately without waiting ticks. */
export function createPausedMockSessionForTest(
  prompt: string,
  scenario: MockScenario,
  isLockedFn: (responseId: string) => boolean = mockIsLocked,
  customResponseId?: string,
  onEvictFn?: (responseId: string, nowMs: number) => void
): MockSession | null {
  while (mockSessions.size >= MAX_MOCK_SESSIONS) {
    if (!evictOneMockSession(isLockedFn, onEvictFn)) return null;
  }
  const nowMs = mockNow();
  const responseId = customResponseId ?? `mock_resp_${crypto.randomUUID().slice(0, 8)}`;
  const session: MockSession = {
    responseId,
    conversationId: `mock_conv_${crypto.randomUUID().slice(0, 8)}`,
    prompt,
    scenario,
    status: "in_progress",
    phase: "waiting_for_input",
    sequenceNumber: 3,
    outputText: "",
    artifacts: [],
    operations: [],
    pendingInputs: [],
    pendingSubmission: null,
    error: null,
    terminal: false,
    waitingForInput: true,
    createdAt: nowMs,
    updatedAt: nowMs,
    fault: {},
    subscribers: new Set(),
  };
  if (scenario === "image") {
    advanceSessionToCompleted(session);
  } else {
    populateInitialPausedState(session, nowMs);
  }
  mockSessions.set(responseId, session);
  return session;
}

export function getMockSession(responseId: string): MockSession | null {
  return mockSessions.get(responseId) ?? null;
}

export function getMockSessionCount(): number {
  return mockSessions.size;
}

export function retrieveMockSnapshot(responseId: string): ResponseSnapshot | null {
  const session = mockSessions.get(responseId);
  if (!session) return null;
  return cloneMockSnapshot(session);
}

/**
 * Performs Layer B validation and mutates the mock session state.
 * Also supports deterministic internal fault fixtures (Cases A, B, C).
 */
export function answerMockSession(
  responseId: string,
  inputRequestId: string,
  answer: AnswerPayload
): { kind: "result"; result: MockAnswerResult } | { kind: "simulated_timeout" } {
  const session = mockSessions.get(responseId);
  if (!session) {
    return {
      kind: "result",
      result: {
        ok: false,
        httpStatus: 404,
        code: "not_found",
        message: "Mock response session not found.",
      },
    };
  }

  if (session.terminal) {
    return {
      kind: "result",
      result: {
        ok: false,
        httpStatus: 409,
        code: "response_terminal",
        message: "This response has already finished.",
      },
    };
  }

  const targetInput = session.pendingInputs.find((p) => p.id === inputRequestId);
  if (!targetInput) {
    return {
      kind: "result",
      result: {
        ok: false,
        httpStatus: 404,
        code: "not_found",
        message: "The specified pending input was not found.",
      },
    };
  }

  if (targetInput.status !== "pending") {
    return {
      kind: "result",
      result: {
        ok: false,
        httpStatus: 409,
        code: "input_not_pending",
        message: "This input request is no longer pending.",
      },
    };
  }

  if (targetInput.expiresAt) {
    const expMs = Date.parse(targetInput.expiresAt);
    if (Number.isFinite(expMs) && mockNow() >= expMs) {
      return {
        kind: "result",
        result: {
          ok: false,
          httpStatus: 409,
          code: "input_expired",
          message: "This input request has expired.",
        },
      };
    }
  }

  // Layer B: answer kind vs input kind
  if (targetInput.kind === "approval") {
    if (answer.kind !== "approval") {
      return {
        kind: "result",
        result: {
          ok: false,
          httpStatus: 400,
          code: "invalid_request",
          message: "Expected an approval answer for this checkpoint.",
        },
      };
    }
    const allowed = targetInput.acceptedAnswers ?? [];
    if (!allowed.includes(answer.decision)) {
      return {
        kind: "result",
        result: {
          ok: false,
          httpStatus: 400,
          code: "invalid_request",
          message: `Decision '${answer.decision}' is not accepted for this approval.`,
        },
      };
    }
  } else {
    if (answer.kind !== "answers") {
      return {
        kind: "result",
        result: {
          ok: false,
          httpStatus: 400,
          code: "invalid_request",
          message: "Expected clarification answers for this question.",
        },
      };
    }
    const questions = targetInput.questions ?? [];
    const qMap = new Map(questions.map((q) => [q.id, q]));
    for (const q of questions) {
      if (q.options.length === 0 && !q.allowText) {
        return {
          kind: "result",
          result: {
            ok: false,
            httpStatus: 400,
            code: "invalid_request",
            message: "This question accepts neither options nor free text.",
          },
        };
      }
    }
    for (const entry of answer.answers) {
      const q = qMap.get(entry.question_id);
      if (!q) {
        return {
          kind: "result",
          result: {
            ok: false,
            httpStatus: 400,
            code: "invalid_request",
            message: `Unknown question_id: ${entry.question_id}.`,
          },
        };
      }
      if (!q.multiple && entry.selected_option_ids.length > 1) {
        return {
          kind: "result",
          result: {
            ok: false,
            httpStatus: 400,
            code: "invalid_request",
            message: "Only one option may be selected for this question.",
          },
        };
      }
      if (!q.allowText && entry.text !== undefined) {
        return {
          kind: "result",
          result: {
            ok: false,
            httpStatus: 400,
            code: "invalid_request",
            message: "Free text is not permitted for this question.",
          },
        };
      }
      const validOpts = new Set(q.options.map((o) => o.id));
      for (const optId of entry.selected_option_ids) {
        if (!validOpts.has(optId)) {
          return {
            kind: "result",
            result: {
              ok: false,
              httpStatus: 400,
              code: "invalid_request",
              message: `Unknown option_id: ${optId}.`,
            },
          };
        }
      }
    }
    if (answer.answers.length < questions.length) {
      return {
        kind: "result",
        result: {
          ok: false,
          httpStatus: 400,
          code: "invalid_request",
          message: "Please answer all questions in this prompt.",
        },
      };
    }
  }

  // Internal fault injection — Case B (same-input & cross-input pending_submission)
  if (session.scenario === "case_b" && !session.fault.caseBTriggered) {
    session.fault.caseBTriggered = true;
    session.pendingSubmission = {
      inputRequestId,
      action: "retry_input",
      error: {
        code: "submission_pending",
        message: "Mock Case B: previous answer requires retry confirmation.",
      },
    };
    bump(session);
    notify(session);
    return {
      kind: "result",
      result: { ok: true, snapshot: cloneMockSnapshot(session) },
    };
  }

  if (session.scenario === "case_b_cross" && !session.fault.caseBTriggered) {
    session.fault.caseBTriggered = true;
    session.fault.caseBCrossSourceInputId = inputRequestId;
    const other = session.pendingInputs.find((p) => p.id !== inputRequestId);
    const targetId = other ? other.id : inputRequestId;
    session.pendingSubmission = {
      inputRequestId: targetId,
      action: "retry_input",
      error: {
        code: "cross_input_pending",
        message: "Mock Case B: pending submission targets another input.",
      },
    };
    bump(session);
    notify(session);
    return {
      kind: "result",
      result: { ok: true, snapshot: cloneMockSnapshot(session) },
    };
  }

  // Internal fault injection — Case C (leaves pending, simulates single-shot timeout)
  if (session.scenario === "case_c" && !session.fault.caseCTriggered) {
    session.fault.caseCTriggered = true;
    return { kind: "simulated_timeout" };
  }

  if (
    session.scenario === "case_c_reveal_pending" &&
    !session.fault.caseCRevealTriggered
  ) {
    session.fault.caseCRevealTriggered = true;
    // Simulate server setting fal.pending_submission AFTER timeout so GET discovers it.
    session.pendingSubmission = {
      inputRequestId,
      action: "retry_input",
      error: {
        code: "delayed_pending_submission",
        message: "Mock Case C->B: pending submission discovered on GET.",
      },
    };
    bump(session);
    return { kind: "simulated_timeout" };
  }

  // Normal mutation: remove answered input from pendingInputs
  session.pendingInputs = session.pendingInputs.filter((p) => p.id !== inputRequestId);
  if (
    session.pendingSubmission?.inputRequestId === inputRequestId ||
    session.fault.caseBCrossSourceInputId === inputRequestId
  ) {
    session.pendingSubmission = null;
    session.fault.caseBCrossSourceInputId = undefined;
  }

  // Approval rejected -> terminal cancelled, zero mock media generated
  if (answer.kind === "approval" && answer.decision === "reject") {
    session.status = "cancelled";
    session.phase = "finished";
    session.terminal = true;
    session.waitingForInput = false;
    session.outputText = "[MOCK MODE] Approval rejected — generation cancelled (0 images created).";
    session.pendingInputs = [];
    session.operations = [];
    bump(session);
    notify(session);
    emitTerminal(session.responseId);
    return {
      kind: "result",
      result: { ok: true, snapshot: cloneMockSnapshot(session) },
    };
  }

  // If other pending inputs remain, stay in waiting_for_input.
  if (session.pendingInputs.length > 0) {
    session.status = "in_progress";
    session.phase = "waiting_for_input";
    session.waitingForInput = true;
    bump(session);
    notify(session);
  } else {
    // All required inputs resolved -> intermediate running snapshot, then async completed!
    startMockGeneration(session);
  }

  // Internal fault injection — Case A (mutated state first, then simulates lost ACK / timeout!)
  if (session.scenario === "case_a" && !session.fault.caseATriggered) {
    session.fault.caseATriggered = true;
    return { kind: "simulated_timeout" };
  }

  return {
    kind: "result",
    result: { ok: true, snapshot: cloneMockSnapshot(session) },
  };
}

/**
 * Streams current mock snapshot and live updates until terminal, waiting_for_input,
 * or pending_submission (matching SDK isAgentStopped semantics).
 */
export async function* streamMockSnapshots(
  session: MockSession,
  signal: AbortSignal
): AsyncGenerator<ResponseSnapshot> {
  if (signal.aborted) return;

  const initial = cloneMockSnapshot(session);
  yield initial;
  if (initial.terminal || initial.waitingForInput || initial.pendingSubmission) {
    return;
  }

  let lastSeq = initial.sequenceNumber;

  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      const done = () => {
        session.subscribers.delete(onUpdate);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const onUpdate = () => done();
      session.subscribers.add(onUpdate);
      signal.addEventListener("abort", done, { once: true });
    });

    if (signal.aborted) return;
    if (session.sequenceNumber <= lastSeq) continue;

    const snap = cloneMockSnapshot(session);
    lastSeq = snap.sequenceNumber;
    yield snap;

    if (snap.terminal || snap.waitingForInput || snap.pendingSubmission) {
      return;
    }
  }
}
