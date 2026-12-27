import { Chess, type Square, type PieceSymbol } from "chess.js";
// @ts-expect-error Bundled as text by scripts/build-worker.mjs
import APP_HTML from "../../dist/ui/app.html";
import {
  buildAutoBanterForAiMove,
  generateAiDecision,
  generateStandaloneBanter,
  testAiProvider,
} from "../server/ai-engine.js";
import { classifyHumanMoveEvent, pickBanterLine } from "../server/banter.js";
import type {
  AdminAuthStatus,
  AdminConfig,
  AiProviderType,
  AiRunnerStatus,
  BanterAuthor,
  BanterEntry,
  BoardSquarePiece,
  CapturedPieces,
  Color,
  GameStateSnapshot,
  GameStatus,
  HumanColorSetting,
  LegalMoveSummary,
  LocalDifficulty,
  MoveRecord,
  PersistedGameFile,
  PieceType,
  PublicAdminConfig,
  ViewMode,
} from "../shared/types.js";

// Minimal Cloudflare Workers runtime types so tsc succeeds without extra devDeps.
interface SqlCursor<T = Record<string, unknown>> {
  toArray(): T[];
}
interface DurableObjectSql {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlCursor<T>;
}
interface DurableObjectStorageLike {
  sql: DurableObjectSql;
}
interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
}
interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}
interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface Env {
  CHESS_ROOM: DurableObjectNamespaceLike;
  ADMIN_PASSWORD?: string;
}

const DEFAULT_START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const SESSION_COOKIE_NAME = "mcp_chess_admin";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const MAX_LOGIN_FAILURES = 5;
const LOGIN_COOLDOWN_MS = 30_000;
const PBKDF2_ITERATIONS = 100_000;

const PIECE_VALUES: Record<PieceType, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const STARTING_COUNTS: Record<PieceType, number> = { p: 8, n: 2, b: 2, r: 2, q: 1, k: 1 };

const DEFAULT_ADMIN_CONFIG: AdminConfig = {
  provider: "local",
  aiDisplayName: "Дипсик",
  localDifficulty: "medium",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: "gpt-4o-mini",
  openaiApiKey: "",
  anthropicBaseUrl: "https://api.anthropic.com",
  anthropicModel: "claude-3-5-sonnet-latest",
  anthropicApiKey: "",
  systemPrompt:
    "Ты сильный и остроумный шахматный соперник. Выбирай легальный сильный ход и добавляй короткий живой подкол или комментарий на русском языке (1 предложение).",
  temperature: 0.5,
  autoReply: true,
  banterEnabled: true,
  banterLevel: "roast",
  banterOnHumanMoves: false,
};

interface PersistedAdminFile extends AdminConfig {
  /** Format: "pbkdf2:<iterations>:<saltHex>:<hashHex>" */
  adminPasswordHash?: string;
}

interface StoredRunnerState {
  lastMoveAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
}

function isValidPieceType(v: string): v is PieceType {
  return v === "p" || v === "n" || v === "b" || v === "r" || v === "q" || v === "k";
}
function isProvider(v: unknown): v is AiProviderType {
  return v === "mcp" || v === "local" || v === "openai_compatible" || v === "anthropic";
}
function isDifficulty(v: unknown): v is LocalDifficulty {
  return v === "easy" || v === "medium" || v === "hard";
}
function isBanterLevel(v: unknown): v is AdminConfig["banterLevel"] {
  return v === "off" || v === "friendly" || v === "sarcastic" || v === "roast";
}
function colorNameEn(c: Color): string {
  return c === "w" ? "White" : "Black";
}
function colorNameRu(c: Color): string {
  return c === "w" ? "белые" : "чёрные";
}
function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array {
  const len = Math.floor(hex.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hashPasswordWeb(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    key,
    256,
  );
  return `pbkdf2:${PBKDF2_ITERATIONS}:${toHex(salt)}:${toHex(new Uint8Array(bits))}`;
}

async function verifyPasswordWeb(password: string, stored: string | undefined): Promise<boolean> {
  if (!stored || !stored.startsWith("pbkdf2:")) return false;
  const parts = stored.split(":");
  if (parts.length !== 4) return false;
  const iterations = Number.parseInt(parts[1], 10);
  const saltHex = parts[2];
  const hashHex = parts[3];
  if (!Number.isFinite(iterations) || iterations < 1000 || !saltHex || !hashHex) return false;
  try {
    const salt = fromHex(saltHex);
    const expected = fromHex(hashHex);
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      key,
      expected.length * 8,
    );
    return timingSafeEqualBytes(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}

function randomTokenHex(byteLen = 32): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function parseCookies(req: Request): Record<string, string> {
  const raw = req.headers.get("Cookie");
  if (!raw) return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    result[key] = decodeURIComponent(val);
  }
  return result;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders ?? {}),
  });
  return new Response(JSON.stringify(body), { status, headers });
}

function htmlResponse(mode: ViewMode): Response {
  const flag = `<script>window.__CHESS_WEB_MODE__ = true; window.__CHESS_VIEW_MODE__ = ${JSON.stringify(mode)};</script>\n</head>`;
  const html = APP_HTML as string;
  const injected = html.includes("</head>") ? html.replace("</head>", () => flag) : html;
  return new Response(injected, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

const MANIFEST_JSON = JSON.stringify({
  name: "MCP Chess",
  short_name: "MCP Chess",
  start_url: "/",
  display: "standalone",
  background_color: "#18181b",
  theme_color: "#3d7a5a",
  icons: [],
});

// Pure game logic helpers matching src/server/game-store.ts
function createFreshGame(options?: {
  humanColor?: HumanColorSetting;
  fen?: string;
  title?: string;
}): PersistedGameFile {
  const startFen = options?.fen?.trim() || DEFAULT_START_FEN;
  const testChess = new Chess();
  testChess.load(startFen);

  let humanColor: Color = "w";
  const req = options?.humanColor ?? "white";
  if (req === "black") humanColor = "b";
  else if (req === "random") humanColor = Math.random() < 0.5 ? "w" : "b";

  const now = new Date().toISOString();
  return {
    gameId: crypto.randomUUID().slice(0, 8),
    title: options?.title?.trim() || "Chess vs AI",
    version: 1,
    createdAt: now,
    updatedAt: now,
    initialFen: testChess.fen(),
    humanColor,
    resignedBy: null,
    drawAgreed: false,
    drawOfferBy: null,
    banter: [],
    moves: [],
  };
}

function rebuildChess(state: PersistedGameFile): Chess {
  const chess = new Chess();
  chess.load(state.initialFen);
  for (const m of state.moves) {
    const res = chess.move(m.san);
    if (!res) throw new Error(`Stored game corruption: illegal move "${m.san}"`);
  }
  return chess;
}

function computeCaptured(chess: Chess): CapturedPieces {
  const remaining: Record<Color, Record<PieceType, number>> = {
    w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
    b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
  };
  for (const row of chess.board()) {
    for (const cell of row) {
      if (cell) remaining[cell.color][cell.type] += 1;
    }
  }
  const order: PieceType[] = ["q", "r", "b", "n", "p"];
  const wCaptured: PieceType[] = [];
  const bCaptured: PieceType[] = [];
  for (const p of order) {
    for (let i = 0; i < Math.max(0, STARTING_COUNTS[p] - remaining.w[p]); i++) wCaptured.push(p);
    for (let i = 0; i < Math.max(0, STARTING_COUNTS[p] - remaining.b[p]); i++) bCaptured.push(p);
  }
  let matW = 0;
  let matB = 0;
  for (const p of order) {
    matW += remaining.w[p] * PIECE_VALUES[p];
    matB += remaining.b[p] * PIECE_VALUES[p];
  }
  return { w: wCaptured, b: bCaptured, materialAdvantage: matW - matB };
}

function findCheckedKingSquare(chess: Chess): string | null {
  if (!chess.inCheck()) return null;
  const turn = chess.turn();
  for (const row of chess.board()) {
    for (const cell of row) {
      if (cell && cell.type === "k" && cell.color === turn) return cell.square;
    }
  }
  return null;
}

function computeStatus(state: PersistedGameFile, chess: Chess): {
  status: GameStatus;
  winner: Color | null;
  statusText: string;
} {
  const humanColor = state.humanColor;
  const aiColor: Color = humanColor === "w" ? "b" : "w";

  if (state.resignedBy) {
    const loser = state.resignedBy === "human" ? humanColor : aiColor;
    const winner: Color = loser === "w" ? "b" : "w";
    const loserLabel = state.resignedBy === "human" ? "Human" : "AI";
    return {
      status: "resigned",
      winner,
      statusText: `${loserLabel} (${colorNameEn(loser)}) resigned. ${colorNameEn(winner)} wins!`,
    };
  }
  if (state.drawAgreed) {
    return { status: "draw_agreement", winner: null, statusText: "Draw by agreement." };
  }
  if (chess.isCheckmate()) {
    const winner: Color = chess.turn() === "w" ? "b" : "w";
    const who = winner === humanColor ? "Human" : "AI";
    return { status: "checkmate", winner, statusText: `Checkmate! ${colorNameEn(winner)} (${who}) wins!` };
  }
  if (chess.isStalemate()) return { status: "stalemate", winner: null, statusText: "Draw by stalemate." };
  if (chess.isThreefoldRepetition()) {
    return { status: "draw_threefold", winner: null, statusText: "Draw by threefold repetition." };
  }
  if (chess.isInsufficientMaterial()) {
    return { status: "draw_insufficient", winner: null, statusText: "Draw by insufficient material." };
  }
  if (typeof chess.isDrawByFiftyMoves === "function" && chess.isDrawByFiftyMoves()) {
    return { status: "draw_fifty_moves", winner: null, statusText: "Draw by fifty-move rule." };
  }
  if (chess.isDraw()) return { status: "draw_fifty_moves", winner: null, statusText: "Draw." };

  const turn = chess.turn();
  const who = turn === humanColor ? "Human" : "AI";
  const checkNote = chess.inCheck() ? " — CHECK!" : "";
  return { status: "active", winner: null, statusText: `${colorNameEn(turn)} to move (${who})${checkNote}` };
}

function buildSnapshot(data: PersistedGameFile, aiName: string): GameStateSnapshot {
  const chess = rebuildChess(data);
  const { status, winner, statusText } = computeStatus(data, chess);
  const aiColor: Color = data.humanColor === "w" ? "b" : "w";
  const initialFullMove = Number.parseInt(data.initialFen.split(" ")[5] ?? "1", 10) || 1;
  const initialTurn: Color = data.initialFen.split(" ")[1] === "b" ? "b" : "w";

  const history: MoveRecord[] = data.moves.map((m, idx) => {
    const ply = idx + 1;
    const offset = initialTurn === "b" ? idx + 1 : idx;
    const moveNumber = initialFullMove + Math.floor(offset / 2);
    const color: Color = offset % 2 === 0 ? "w" : "b";
    return {
      ply,
      moveNumber,
      color,
      san: m.san,
      uci: m.uci,
      from: m.from,
      to: m.to,
      piece: m.piece,
      captured: m.captured,
      promotion: m.promotion,
      fen: m.fen,
      playedBy: m.playedBy,
      timestamp: m.timestamp,
    };
  });

  const last = history.length > 0 ? history[history.length - 1] : null;
  const legalMoves: LegalMoveSummary[] =
    status === "active"
      ? chess.moves({ verbose: true }).map((m) => ({
          from: m.from,
          to: m.to,
          san: m.san,
          uci: `${m.from}${m.to}${m.promotion ?? ""}`,
          promotion: m.promotion,
          capture: Boolean(m.captured),
        }))
      : [];

  const board: Array<Array<BoardSquarePiece | null>> = chess.board().map((row) =>
    row.map((cell) => (cell ? { square: cell.square, type: cell.type, color: cell.color } : null)),
  );

  const pgnHeader = [
    `[Event "${data.title.replace(/"/g, "'")}"]`,
    `[Date "${data.createdAt.slice(0, 10).replace(/-/g, ".")}"]`,
    `[White "${data.humanColor === "w" ? "Human" : "AI"}"]`,
    `[Black "${data.humanColor === "b" ? "Human" : "AI"}"]`,
    `[Result "${status === "active" ? "*" : winner === "w" ? "1-0" : winner === "b" ? "0-1" : "1/2-1/2"}"]`,
    data.initialFen !== DEFAULT_START_FEN ? `[SetUp "1"]\n[FEN "${data.initialFen}"]` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const moveText = chess.pgn({ maxWidth: 80, newline: "\n" });
  const fullPgn = moveText ? `${pgnHeader}\n\n${moveText}` : pgnHeader;

  return {
    gameId: data.gameId,
    title: data.title,
    version: data.version,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
    initialFen: data.initialFen,
    fen: chess.fen(),
    pgn: fullPgn,
    turn: chess.turn(),
    humanColor: data.humanColor,
    aiColor,
    status,
    winner,
    statusText,
    inCheck: chess.inCheck(),
    checkedKingSquare: findCheckedKingSquare(chess),
    lastMove: last
      ? { from: last.from, to: last.to, san: last.san, uci: last.uci, playedBy: last.playedBy }
      : null,
    history,
    captured: computeCaptured(chess),
    legalMoves,
    drawOfferBy: data.drawOfferBy,
    banter: Array.isArray(data.banter) ? data.banter.slice(-120) : [],
    board,
    ascii: chess.ascii(),
    aiName: aiName || "Дипсик",
  };
}

export class ChessRoom {
  private readonly ctx: DurableObjectStateLike;
  private readonly env: Env;
  private aiThinking = false;

  constructor(ctx: DurableObjectStateLike, env: Env) {
    this.ctx = ctx;
    this.env = env;
    void ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )
      `);
      if (!this.getJson<PersistedGameFile>("game")) {
        const fresh = createFreshGame();
        const opener = pickBanterLine("game_start", "roast", []);
        if (opener) {
          fresh.banter.push({
            id: crypto.randomUUID().slice(0, 8),
            author: "ai",
            senderName: DEFAULT_ADMIN_CONFIG.aiDisplayName,
            text: opener,
            movePly: 0,
            tag: "start",
            timestamp: new Date().toISOString(),
          });
        }
        this.setJson("game", fresh);
      }
      if (!this.getJson<PersistedAdminFile>("config")) {
        const cfg: PersistedAdminFile = { ...DEFAULT_ADMIN_CONFIG };
        if (this.env.ADMIN_PASSWORD && this.env.ADMIN_PASSWORD.trim().length >= 4) {
          cfg.adminPasswordHash = await hashPasswordWeb(this.env.ADMIN_PASSWORD.trim());
        }
        this.setJson("config", cfg);
      }
    });
  }

  private getJson<T>(key: string): T | null {
    const rows = this.ctx.storage.sql.exec<{ value: string }>(
      "SELECT value FROM kv WHERE key = ?",
      key,
    ).toArray();
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows[0].value) as T;
    } catch {
      return null;
    }
  }

  private setJson(key: string, value: unknown): void {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)",
      key,
      JSON.stringify(value),
    );
  }

  private getGame(): PersistedGameFile {
    const g = this.getJson<PersistedGameFile>("game");
    if (g && typeof g.initialFen === "string" && Array.isArray(g.moves)) return g;
    const fresh = createFreshGame();
    this.setJson("game", fresh);
    return fresh;
  }

  private getAdminFile(): PersistedAdminFile {
    const raw = this.getJson<Partial<PersistedAdminFile>>("config") ?? {};
    return {
      provider: isProvider(raw.provider) ? raw.provider : DEFAULT_ADMIN_CONFIG.provider,
      aiDisplayName:
        typeof raw.aiDisplayName === "string" && raw.aiDisplayName.trim()
          ? raw.aiDisplayName.trim()
          : DEFAULT_ADMIN_CONFIG.aiDisplayName,
      localDifficulty: isDifficulty(raw.localDifficulty)
        ? raw.localDifficulty
        : DEFAULT_ADMIN_CONFIG.localDifficulty,
      openaiBaseUrl:
        typeof raw.openaiBaseUrl === "string" && raw.openaiBaseUrl.trim()
          ? raw.openaiBaseUrl.trim().replace(/\/+$/, "")
          : DEFAULT_ADMIN_CONFIG.openaiBaseUrl,
      openaiModel:
        typeof raw.openaiModel === "string" && raw.openaiModel.trim()
          ? raw.openaiModel.trim()
          : DEFAULT_ADMIN_CONFIG.openaiModel,
      openaiApiKey: typeof raw.openaiApiKey === "string" ? raw.openaiApiKey : "",
      anthropicBaseUrl:
        typeof raw.anthropicBaseUrl === "string" && raw.anthropicBaseUrl.trim()
          ? raw.anthropicBaseUrl.trim().replace(/\/+$/, "")
          : DEFAULT_ADMIN_CONFIG.anthropicBaseUrl,
      anthropicModel:
        typeof raw.anthropicModel === "string" && raw.anthropicModel.trim()
          ? raw.anthropicModel.trim()
          : DEFAULT_ADMIN_CONFIG.anthropicModel,
      anthropicApiKey: typeof raw.anthropicApiKey === "string" ? raw.anthropicApiKey : "",
      systemPrompt:
        typeof raw.systemPrompt === "string" ? raw.systemPrompt : DEFAULT_ADMIN_CONFIG.systemPrompt,
      temperature:
        typeof raw.temperature === "number" && Number.isFinite(raw.temperature)
          ? Math.min(2, Math.max(0, raw.temperature))
          : DEFAULT_ADMIN_CONFIG.temperature,
      autoReply: typeof raw.autoReply === "boolean" ? raw.autoReply : DEFAULT_ADMIN_CONFIG.autoReply,
      banterEnabled:
        typeof raw.banterEnabled === "boolean" ? raw.banterEnabled : DEFAULT_ADMIN_CONFIG.banterEnabled,
      banterLevel: isBanterLevel(raw.banterLevel) ? raw.banterLevel : DEFAULT_ADMIN_CONFIG.banterLevel,
      banterOnHumanMoves:
        typeof raw.banterOnHumanMoves === "boolean"
          ? raw.banterOnHumanMoves
          : DEFAULT_ADMIN_CONFIG.banterOnHumanMoves,
      adminPasswordHash:
        typeof raw.adminPasswordHash === "string" && raw.adminPasswordHash.startsWith("pbkdf2:")
          ? raw.adminPasswordHash
          : undefined,
    };
  }

  private getInternalConfig(): AdminConfig {
    const { adminPasswordHash: _ignored, ...rest } = this.getAdminFile();
    return rest;
  }

  private getPublicConfig(): PublicAdminConfig {
    const file = this.getAdminFile();
    return {
      provider: file.provider,
      aiDisplayName: file.aiDisplayName,
      localDifficulty: file.localDifficulty,
      openaiBaseUrl: file.openaiBaseUrl,
      openaiModel: file.openaiModel,
      hasOpenaiKey: Boolean(file.openaiApiKey.trim()),
      openaiApiKeyMasked: maskSecret(file.openaiApiKey),
      anthropicBaseUrl: file.anthropicBaseUrl,
      anthropicModel: file.anthropicModel,
      hasAnthropicKey: Boolean(file.anthropicApiKey.trim()),
      anthropicApiKeyMasked: maskSecret(file.anthropicApiKey),
      systemPrompt: file.systemPrompt,
      temperature: file.temperature,
      autoReply: file.autoReply,
      banterEnabled: file.banterEnabled,
      banterLevel: file.banterLevel,
      banterOnHumanMoves: file.banterOnHumanMoves,
      hasAdminPassword: Boolean(file.adminPasswordHash),
    };
  }

  private getRunnerState(): StoredRunnerState {
    return (
      this.getJson<StoredRunnerState>("runner") ?? {
        lastMoveAt: null,
        lastLatencyMs: null,
        lastError: null,
      }
    );
  }

  private getRunnerStatus(): AiRunnerStatus {
    const cfg = this.getInternalConfig();
    const r = this.getRunnerState();
    return {
      thinking: this.aiThinking,
      provider: cfg.provider,
      aiDisplayName: cfg.aiDisplayName,
      lastMoveAt: r.lastMoveAt,
      lastLatencyMs: r.lastLatencyMs,
      lastError: r.lastError,
    };
  }

  private getSessions(): Record<string, number> {
    return this.getJson<Record<string, number>>("sessions") ?? {};
  }

  private createSession(): string {
    const now = Date.now();
    const sessions = this.getSessions();
    // Prune expired tokens
    for (const [k, exp] of Object.entries(sessions)) {
      if (now > exp) delete sessions[k];
    }
    const token = randomTokenHex(32);
    sessions[token] = now + SESSION_TTL_MS;
    this.setJson("sessions", sessions);
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${maxAgeSec}`;
  }

  private clearSession(req: Request): string {
    const token = parseCookies(req)[SESSION_COOKIE_NAME];
    if (token) {
      const sessions = this.getSessions();
      delete sessions[token];
      this.setJson("sessions", sessions);
    }
    return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`;
  }

  private isAuthenticated(req: Request): boolean {
    const token = parseCookies(req)[SESSION_COOKIE_NAME];
    if (!token) return false;
    const sessions = this.getSessions();
    const expiresAt = sessions[token];
    if (!expiresAt) return false;
    if (Date.now() > expiresAt) {
      delete sessions[token];
      this.setJson("sessions", sessions);
      return false;
    }
    return true;
  }

  private getAuthStatus(req: Request): AdminAuthStatus {
    return {
      passwordConfigured: Boolean(this.getAdminFile().adminPasswordHash),
      authenticated: this.isAuthenticated(req),
    };
  }

  private applyMove(params: {
    move?: string;
    from?: string;
    to?: string;
    promotion?: PieceType;
    actor: "human" | "ai";
    enforceTurn?: boolean;
  }): { snapshot: GameStateSnapshot; playedSan: string } {
    const data = this.getGame();
    const chess = rebuildChess(data);
    const { status } = computeStatus(data, chess);
    if (status !== "active") {
      throw new Error(`Game is already over (${status}). Start a new game to play again.`);
    }

    const expectedActor: "human" | "ai" = chess.turn() === data.humanColor ? "human" : "ai";
    const enforce = params.enforceTurn ?? true;
    if (enforce && params.actor !== expectedActor) {
      throw new Error(
        `It is not ${params.actor}'s turn. Current turn: ${colorNameEn(chess.turn())} (${colorNameRu(chess.turn())}, ${expectedActor}).`,
      );
    }

    let result;
    const rawMove = params.move?.trim();
    if (rawMove) {
      const uciMatch = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/i.exec(rawMove);
      if (uciMatch) {
        result = chess.move({
          from: uciMatch[1].toLowerCase() as Square,
          to: uciMatch[2].toLowerCase() as Square,
          promotion: uciMatch[3]?.toLowerCase() as PieceSymbol | undefined,
        });
      } else {
        const normalizedSan = rawMove.replace(/^0-0-0$/, "O-O-O").replace(/^0-0$/, "O-O");
        result = chess.move(normalizedSan);
      }
    } else if (params.from && params.to) {
      result = chess.move({
        from: params.from.toLowerCase() as Square,
        to: params.to.toLowerCase() as Square,
        promotion: params.promotion,
      });
    } else {
      throw new Error("Provide either 'move' (SAN/UCI) or 'from' + 'to' squares.");
    }

    if (!result) throw new Error(`Illegal move: "${rawMove ?? `${params.from}${params.to}`}".`);

    const uci = `${result.from}${result.to}${result.promotion ?? ""}`;
    const next: PersistedGameFile = {
      ...data,
      version: data.version + 1,
      updatedAt: new Date().toISOString(),
      drawOfferBy: null,
      moves: [
        ...data.moves,
        {
          san: result.san,
          uci,
          from: result.from,
          to: result.to,
          piece: result.piece,
          captured: result.captured && isValidPieceType(result.captured) ? result.captured : undefined,
          promotion:
            result.promotion && isValidPieceType(result.promotion) ? result.promotion : undefined,
          fen: chess.fen(),
          playedBy: enforce ? params.actor : expectedActor,
          timestamp: new Date().toISOString(),
        },
      ],
    };
    this.setJson("game", next);
    const cfg = this.getInternalConfig();
    return { snapshot: buildSnapshot(next, cfg.aiDisplayName), playedSan: result.san };
  }

  private addBanter(params: {
    author: BanterAuthor;
    senderName?: string;
    text: string;
    movePly?: number;
    tag?: string;
  }): { snapshot: GameStateSnapshot; entry: BanterEntry } {
    const cleanText = params.text.trim().slice(0, 400);
    if (!cleanText) throw new Error("Banter text cannot be empty.");
    const data = this.getGame();
    const defaultName: Record<BanterAuthor, string> = {
      ai: "ИИ",
      admin: "Админ",
      human: "Игрок",
      system: "Система",
    };
    const entry: BanterEntry = {
      id: crypto.randomUUID().slice(0, 8),
      author: params.author,
      senderName: params.senderName?.trim() || defaultName[params.author],
      text: cleanText,
      movePly: params.movePly ?? data.moves.length,
      tag: params.tag,
      timestamp: new Date().toISOString(),
    };
    const next: PersistedGameFile = {
      ...data,
      version: data.version + 1,
      updatedAt: new Date().toISOString(),
      banter: [...(Array.isArray(data.banter) ? data.banter : []).slice(-119), entry],
    };
    this.setJson("game", next);
    const cfg = this.getInternalConfig();
    return { snapshot: buildSnapshot(next, cfg.aiDisplayName), entry };
  }

  private maybeReactToHumanMove(after: GameStateSnapshot): void {
    const cfg = this.getInternalConfig();
    if (!cfg.banterEnabled || cfg.banterLevel === "off") return;
    if (!cfg.banterOnHumanMoves && cfg.provider !== "mcp") return;
    const last = after.history[after.history.length - 1];
    if (!last) return;
    const event = classifyHumanMoveEvent(after, {
      san: last.san,
      captured: last.captured,
      promotion: last.promotion,
    });
    if (!event) return;
    if (cfg.banterOnHumanMoves || event === "checkmate_human_win" || event === "draw") {
      const text = pickBanterLine(event, cfg.banterLevel, after.banter);
      if (text) {
        this.addBanter({
          author: "ai",
          senderName: cfg.aiDisplayName || "Дипсик",
          text,
          movePly: after.history.length,
          tag: "auto",
        });
      }
    }
  }

  private async runConfiguredAiMove(forceEvenInMcp = false): Promise<GameStateSnapshot> {
    if (this.aiThinking) throw new Error("ИИ уже думает над ходом.");
    const cfg = this.getInternalConfig();
    const before = buildSnapshot(this.getGame(), cfg.aiDisplayName);
    if (!forceEvenInMcp && cfg.provider === "mcp") return before;
    if (before.status !== "active" || before.turn !== before.aiColor) return before;

    const materialBeforeForAi =
      before.aiColor === "w" ? before.captured.materialAdvantage : -before.captured.materialAdvantage;

    this.aiThinking = true;
    const runner = this.getRunnerState();
    this.setJson("runner", { ...runner, lastError: null });
    try {
      const decision = await generateAiDecision(before, cfg);
      const latestCheck = this.getGame();
      if (latestCheck.gameId !== before.gameId || latestCheck.version !== before.version) {
        return buildSnapshot(latestCheck, cfg.aiDisplayName);
      }
      const { snapshot, playedSan } = this.applyMove({
        move: decision.move,
        actor: "ai",
        enforceTurn: true,
      });
      this.setJson("runner", {
        lastMoveAt: new Date().toISOString(),
        lastLatencyMs: decision.latencyMs,
        lastError: null,
      });
      const lastRecord = snapshot.history[snapshot.history.length - 1];
      const banterText =
        decision.banter ||
        buildAutoBanterForAiMove(
          snapshot,
          playedSan,
          lastRecord?.captured,
          lastRecord?.promotion,
          materialBeforeForAi,
          cfg,
        );
      if (banterText) {
        return this.addBanter({
          author: "ai",
          senderName: cfg.aiDisplayName || "Дипсик",
          text: banterText,
          movePly: snapshot.history.length,
          tag: decision.usedFallback ? "fallback" : cfg.provider,
        }).snapshot;
      }
      return snapshot;
    } catch (err) {
      this.setJson("runner", {
        ...this.getRunnerState(),
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      this.aiThinking = false;
    }
  }

  private async readJsonBody(req: Request): Promise<Record<string, unknown>> {
    const raw = (await req.text()).trim();
    if (!raw) return {};
    if (raw.length > 1024 * 1024) throw new Error("Request body too large");
    return JSON.parse(raw) as Record<string, unknown>;
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const method = request.method;

      if (method === "GET" && url.pathname === "/api/health") {
        return jsonResponse({ ok: true, runtime: "cloudflare-workers", runner: this.getRunnerStatus() });
      }

      // ── Admin Auth Endpoints ───────────────────────────────────────────────
      if (method === "GET" && url.pathname === "/api/admin/auth") {
        return jsonResponse(this.getAuthStatus(request));
      }

      if (method === "POST" && url.pathname === "/api/admin/setup") {
        const file = this.getAdminFile();
        if (file.adminPasswordHash) {
          return jsonResponse(
            { isError: true, error: "Пароль администратора уже задан. Войдите в систему." },
            409,
          );
        }
        const body = await this.readJsonBody(request);
        const password = typeof body.password === "string" ? body.password.trim() : "";
        if (password.length < 4) {
          return jsonResponse(
            { isError: true, error: "Пароль должен быть не короче 4 символов." },
            400,
          );
        }
        const hash = await hashPasswordWeb(password);
        this.setJson("config", { ...file, adminPasswordHash: hash });
        const cookie = this.createSession();
        return jsonResponse(
          { ok: true, auth: { passwordConfigured: true, authenticated: true } },
          200,
          { "Set-Cookie": cookie },
        );
      }

      if (method === "POST" && url.pathname === "/api/admin/login") {
        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const fails = this.getJson<Record<string, { count: number; blockedUntil: number }>>("fails") ?? {};
        const fail = fails[ip];
        if (fail && Date.now() < fail.blockedUntil) {
          const waitSec = Math.ceil((fail.blockedUntil - Date.now()) / 1000);
          return jsonResponse(
            { isError: true, error: `Слишком много попыток входа. Подождите ${waitSec} сек.` },
            429,
          );
        }
        const file = this.getAdminFile();
        if (!file.adminPasswordHash) {
          return jsonResponse(
            { isError: true, error: "Пароль ещё не задан. Сначала создайте пароль администратора." },
            400,
          );
        }
        const body = await this.readJsonBody(request);
        const password = typeof body.password === "string" ? body.password : "";
        const ok = await verifyPasswordWeb(password, file.adminPasswordHash);
        if (!ok) {
          const nextCount = (fail?.count ?? 0) + 1;
          if (nextCount >= MAX_LOGIN_FAILURES) {
            fails[ip] = { count: 0, blockedUntil: Date.now() + LOGIN_COOLDOWN_MS };
            this.setJson("fails", fails);
            return jsonResponse(
              { isError: true, error: `Неверный пароль. Блокировка на ${Math.round(LOGIN_COOLDOWN_MS / 1000)} сек.` },
              429,
            );
          }
          fails[ip] = { count: nextCount, blockedUntil: 0 };
          this.setJson("fails", fails);
          return jsonResponse(
            { isError: true, error: `Неверный пароль (осталось попыток: ${MAX_LOGIN_FAILURES - nextCount}).` },
            401,
          );
        }
        delete fails[ip];
        this.setJson("fails", fails);
        const cookie = this.createSession();
        return jsonResponse(
          { ok: true, auth: { passwordConfigured: true, authenticated: true } },
          200,
          { "Set-Cookie": cookie },
        );
      }

      if (method === "POST" && url.pathname === "/api/admin/logout") {
        const cookie = this.clearSession(request);
        return jsonResponse(
          { ok: true, auth: { passwordConfigured: Boolean(this.getAdminFile().adminPasswordHash), authenticated: false } },
          200,
          { "Set-Cookie": cookie },
        );
      }

      // ── Protected Admin API ────────────────────────────────────────────────
      if (url.pathname.startsWith("/api/admin/")) {
        if (!this.isAuthenticated(request)) {
          return jsonResponse(
            {
              isError: true,
              error: "Требуется вход администратора.",
              authRequired: true,
              passwordConfigured: Boolean(this.getAdminFile().adminPasswordHash),
            },
            401,
          );
        }

        if (method === "GET" && url.pathname === "/api/admin/state") {
          const cfg = this.getInternalConfig();
          return jsonResponse({
            snapshot: buildSnapshot(this.getGame(), cfg.aiDisplayName),
            config: this.getPublicConfig(),
            runner: this.getRunnerStatus(),
            auth: this.getAuthStatus(request),
          });
        }

        if (method === "POST" && url.pathname === "/api/admin/password") {
          const body = await this.readJsonBody(request);
          const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : "";
          const newPassword = typeof body.newPassword === "string" ? body.newPassword.trim() : "";
          const file = this.getAdminFile();
          const ok = await verifyPasswordWeb(currentPassword, file.adminPasswordHash);
          if (!ok) return jsonResponse({ isError: true, error: "Текущий пароль указан неверно." }, 403);
          if (newPassword.length < 4) {
            return jsonResponse({ isError: true, error: "Пароль должен быть не короче 4 символов." }, 400);
          }
          const hash = await hashPasswordWeb(newPassword);
          this.setJson("config", { ...file, adminPasswordHash: hash });
          this.setJson("sessions", {});
          const cookie = this.createSession();
          return jsonResponse(
            { ok: true, message: "Пароль администратора обновлён." },
            200,
            { "Set-Cookie": cookie },
          );
        }

        if (method === "POST" && url.pathname === "/api/admin/config") {
          const body = (await this.readJsonBody(request)) as Partial<AdminConfig> & {
            clearOpenaiKey?: boolean;
            clearAnthropicKey?: boolean;
          };
          const current = this.getAdminFile();
          const next: PersistedAdminFile = {
            ...current,
            provider: isProvider(body.provider) ? body.provider : current.provider,
            aiDisplayName:
              typeof body.aiDisplayName === "string" && body.aiDisplayName.trim()
                ? body.aiDisplayName.trim().slice(0, 60)
                : current.aiDisplayName,
            localDifficulty: isDifficulty(body.localDifficulty)
              ? body.localDifficulty
              : current.localDifficulty,
            openaiBaseUrl:
              typeof body.openaiBaseUrl === "string" && body.openaiBaseUrl.trim()
                ? body.openaiBaseUrl.trim().replace(/\/+$/, "")
                : current.openaiBaseUrl,
            openaiModel:
              typeof body.openaiModel === "string" && body.openaiModel.trim()
                ? body.openaiModel.trim()
                : current.openaiModel,
            openaiApiKey: body.clearOpenaiKey
              ? ""
              : typeof body.openaiApiKey === "string" && body.openaiApiKey.trim()
                ? body.openaiApiKey.trim()
                : current.openaiApiKey,
            anthropicBaseUrl:
              typeof body.anthropicBaseUrl === "string" && body.anthropicBaseUrl.trim()
                ? body.anthropicBaseUrl.trim().replace(/\/+$/, "")
                : current.anthropicBaseUrl,
            anthropicModel:
              typeof body.anthropicModel === "string" && body.anthropicModel.trim()
                ? body.anthropicModel.trim()
                : current.anthropicModel,
            anthropicApiKey: body.clearAnthropicKey
              ? ""
              : typeof body.anthropicApiKey === "string" && body.anthropicApiKey.trim()
                ? body.anthropicApiKey.trim()
                : current.anthropicApiKey,
            systemPrompt:
              typeof body.systemPrompt === "string"
                ? body.systemPrompt.slice(0, 2000)
                : current.systemPrompt,
            temperature:
              typeof body.temperature === "number" && Number.isFinite(body.temperature)
                ? Math.min(2, Math.max(0, body.temperature))
                : current.temperature,
            autoReply: typeof body.autoReply === "boolean" ? body.autoReply : current.autoReply,
            banterEnabled:
              typeof body.banterEnabled === "boolean" ? body.banterEnabled : current.banterEnabled,
            banterLevel: isBanterLevel(body.banterLevel) ? body.banterLevel : current.banterLevel,
            banterOnHumanMoves:
              typeof body.banterOnHumanMoves === "boolean"
                ? body.banterOnHumanMoves
                : current.banterOnHumanMoves,
            adminPasswordHash: current.adminPasswordHash,
          };
          this.setJson("config", next);
          this.setJson("runner", { ...this.getRunnerState(), lastError: null });
          return jsonResponse({ config: this.getPublicConfig(), runner: this.getRunnerStatus() });
        }

        if (method === "POST" && url.pathname === "/api/admin/test-ai") {
          const body = await this.readJsonBody(request);
          const current = this.getInternalConfig();
          const candidate: AdminConfig = {
            ...current,
            ...(body as Partial<AdminConfig>),
            openaiApiKey:
              typeof body.openaiApiKey === "string" && body.openaiApiKey.trim()
                ? body.openaiApiKey.trim()
                : current.openaiApiKey,
            anthropicApiKey:
              typeof body.anthropicApiKey === "string" && body.anthropicApiKey.trim()
                ? body.anthropicApiKey.trim()
                : current.anthropicApiKey,
          };
          const result = await testAiProvider(candidate);
          return jsonResponse(result);
        }

        if (method === "POST" && url.pathname === "/api/admin/ai-move") {
          const snapshot = await this.runConfiguredAiMove(true);
          return jsonResponse({ snapshot, runner: this.getRunnerStatus() });
        }

        if (method === "POST" && url.pathname === "/api/admin/banter") {
          const body = await this.readJsonBody(request);
          const cfg = this.getInternalConfig();
          if (Boolean(body.generate)) {
            const snap = buildSnapshot(this.getGame(), cfg.aiDisplayName);
            const text = await generateStandaloneBanter(snap, cfg);
            const { snapshot, entry } = this.addBanter({
              author: "ai",
              senderName: cfg.aiDisplayName || "Дипсик",
              text,
              tag: "generated",
            });
            return jsonResponse({ snapshot, entry });
          }
          const rawAuthor = body.author;
          const author: BanterAuthor =
            rawAuthor === "ai" || rawAuthor === "admin" || rawAuthor === "human" || rawAuthor === "system"
              ? rawAuthor
              : "admin";
          const text = typeof body.text === "string" ? body.text : "";
          const senderName =
            typeof body.senderName === "string" && body.senderName.trim()
              ? body.senderName.trim()
              : author === "ai"
                ? cfg.aiDisplayName || "Дипсик"
                : undefined;
          const { snapshot, entry } = this.addBanter({ author, senderName, text, tag: "manual" });
          return jsonResponse({ snapshot, entry });
        }

        if (method === "POST" && url.pathname === "/api/admin/clear-banter") {
          const data = this.getGame();
          const next: PersistedGameFile = {
            ...data,
            version: data.version + 1,
            updatedAt: new Date().toISOString(),
            banter: [],
          };
          this.setJson("game", next);
          const cfg = this.getInternalConfig();
          return jsonResponse({ snapshot: buildSnapshot(next, cfg.aiDisplayName) });
        }

        if (method === "POST" && url.pathname === "/api/admin/resign") {
          const body = await this.readJsonBody(request);
          const side = body.side === "ai" ? "ai" : "human";
          const data = this.getGame();
          const chess = rebuildChess(data);
          const { status } = computeStatus(data, chess);
          if (status !== "active") throw new Error(`Game is already over (${status}).`);
          const next: PersistedGameFile = {
            ...data,
            version: data.version + 1,
            updatedAt: new Date().toISOString(),
            resignedBy: side,
            drawOfferBy: null,
          };
          this.setJson("game", next);
          const cfg = this.getInternalConfig();
          let snapshot = buildSnapshot(next, cfg.aiDisplayName);
          if (cfg.banterEnabled && cfg.banterLevel !== "off") {
            const line = pickBanterLine(
              side === "human" ? "resign_human" : "resign_ai",
              cfg.banterLevel,
              snapshot.banter,
            );
            if (line) {
              snapshot = this.addBanter({
                author: "ai",
                senderName: cfg.aiDisplayName || "Дипсик",
                text: line,
                tag: "auto",
              }).snapshot;
            }
          }
          return jsonResponse({ snapshot });
        }

        if (method === "POST" && url.pathname === "/api/admin/force-draw") {
          const data = this.getGame();
          const next: PersistedGameFile = {
            ...data,
            version: data.version + 1,
            updatedAt: new Date().toISOString(),
            drawAgreed: true,
            drawOfferBy: null,
          };
          this.setJson("game", next);
          const cfg = this.getInternalConfig();
          return jsonResponse({ snapshot: buildSnapshot(next, cfg.aiDisplayName) });
        }

        return jsonResponse({ isError: true, error: "Unknown admin endpoint." }, 404);
      }

      // ── Public Player / Spectator API ──────────────────────────────────────
      if (method === "POST" && url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice("/api/".length);
        const args = await this.readJsonBody(request);
        const cfg = this.getInternalConfig();

        switch (action) {
          case "app_get_state": {
            const snapshot = buildSnapshot(this.getGame(), cfg.aiDisplayName);
            const runner = this.getRunnerStatus();
            if (
              typeof args.knownGameId === "string" &&
              typeof args.knownVersion === "number" &&
              snapshot.gameId === args.knownGameId &&
              snapshot.version === args.knownVersion
            ) {
              return jsonResponse({
                structuredContent: {
                  unchanged: true,
                  gameId: snapshot.gameId,
                  version: snapshot.version,
                  aiName: snapshot.aiName,
                  runner,
                },
              });
            }
            return jsonResponse({ structuredContent: snapshot, runner });
          }

          case "app_make_move": {
            const { snapshot } = this.applyMove({
              from: typeof args.from === "string" ? args.from : undefined,
              to: typeof args.to === "string" ? args.to : undefined,
              move: typeof args.move === "string" ? args.move : undefined,
              promotion: typeof args.promotion === "string" ? (args.promotion as PieceType) : undefined,
              actor: "human",
              enforceTurn: !Boolean(args.freePlay),
            });
            this.maybeReactToHumanMove(snapshot);
            if (!Boolean(args.freePlay) && cfg.autoReply && cfg.provider !== "mcp") {
              this.ctx.waitUntil(
                this.runConfiguredAiMove(false).catch(() => {
                  // Recorded in runner.lastError
                }),
              );
            }
            return jsonResponse({
              structuredContent: buildSnapshot(this.getGame(), cfg.aiDisplayName),
              runner: this.getRunnerStatus(),
            });
          }

          case "app_new_game": {
            const fresh = createFreshGame({
              humanColor:
                typeof args.humanColor === "string"
                  ? (args.humanColor as HumanColorSetting)
                  : undefined,
              fen: typeof args.fen === "string" ? args.fen : undefined,
              title: typeof args.title === "string" ? args.title : undefined,
            });
            if (cfg.banterEnabled && cfg.banterLevel !== "off") {
              const opener = pickBanterLine("game_start", cfg.banterLevel, []);
              if (opener) {
                fresh.banter.push({
                  id: crypto.randomUUID().slice(0, 8),
                  author: "ai",
                  senderName: cfg.aiDisplayName || "Дипсик",
                  text: opener,
                  movePly: 0,
                  tag: "start",
                  timestamp: new Date().toISOString(),
                });
              }
            }
            this.setJson("game", fresh);
            if (cfg.autoReply && cfg.provider !== "mcp") {
              this.ctx.waitUntil(
                this.runConfiguredAiMove(false).catch(() => {
                  // Recorded in runner.lastError
                }),
              );
            }
            return jsonResponse({
              structuredContent: buildSnapshot(this.getGame(), cfg.aiDisplayName),
              runner: this.getRunnerStatus(),
            });
          }

          case "app_undo_move": {
            const data = this.getGame();
            if (data.resignedBy || data.drawAgreed) {
              const next: PersistedGameFile = {
                ...data,
                version: data.version + 1,
                updatedAt: new Date().toISOString(),
                resignedBy: null,
                drawAgreed: false,
                drawOfferBy: null,
              };
              this.setJson("game", next);
              return jsonResponse({
                structuredContent: buildSnapshot(next, cfg.aiDisplayName),
                runner: this.getRunnerStatus(),
              });
            }
            if (data.moves.length === 0) throw new Error("No moves to undo.");
            const plies = typeof args.plies === "number" ? args.plies : 1;
            const count = Math.max(1, Math.min(plies, data.moves.length));
            const next: PersistedGameFile = {
              ...data,
              version: data.version + 1,
              updatedAt: new Date().toISOString(),
              drawOfferBy: null,
              moves: data.moves.slice(0, data.moves.length - count),
            };
            this.setJson("game", next);
            return jsonResponse({
              structuredContent: buildSnapshot(next, cfg.aiDisplayName),
              runner: this.getRunnerStatus(),
            });
          }

          case "app_resign": {
            const data = this.getGame();
            const chess = rebuildChess(data);
            const { status } = computeStatus(data, chess);
            if (status !== "active") throw new Error(`Game is already over (${status}).`);
            const next: PersistedGameFile = {
              ...data,
              version: data.version + 1,
              updatedAt: new Date().toISOString(),
              resignedBy: "human",
              drawOfferBy: null,
            };
            this.setJson("game", next);
            let snapshot = buildSnapshot(next, cfg.aiDisplayName);
            if (cfg.banterEnabled && cfg.banterLevel !== "off") {
              const line = pickBanterLine("resign_human", cfg.banterLevel, snapshot.banter);
              if (line) {
                snapshot = this.addBanter({
                  author: "ai",
                  senderName: cfg.aiDisplayName || "Дипсик",
                  text: line,
                  tag: "auto",
                }).snapshot;
              }
            }
            return jsonResponse({ structuredContent: snapshot, runner: this.getRunnerStatus() });
          }

          case "app_offer_draw": {
            const data = this.getGame();
            const chess = rebuildChess(data);
            const { status } = computeStatus(data, chess);
            if (status !== "active") throw new Error(`Game is already over (${status}).`);
            const next: PersistedGameFile = {
              ...data,
              version: data.version + 1,
              updatedAt: new Date().toISOString(),
              drawAgreed: data.drawOfferBy === "ai",
              drawOfferBy: data.drawOfferBy === "ai" ? null : "human",
            };
            this.setJson("game", next);
            return jsonResponse({
              structuredContent: buildSnapshot(next, cfg.aiDisplayName),
              runner: this.getRunnerStatus(),
            });
          }

          case "app_decline_draw": {
            const data = this.getGame();
            const next: PersistedGameFile = {
              ...data,
              version: data.version + 1,
              updatedAt: new Date().toISOString(),
              drawOfferBy: null,
            };
            this.setJson("game", next);
            return jsonResponse({
              structuredContent: buildSnapshot(next, cfg.aiDisplayName),
              runner: this.getRunnerStatus(),
            });
          }

          case "app_send_comment": {
            const text = typeof args.text === "string" ? args.text : "";
            const { snapshot } = this.addBanter({
              author: "human",
              senderName: "Игрок",
              text,
            });
            return jsonResponse({ structuredContent: snapshot, runner: this.getRunnerStatus() });
          }

          default:
            return jsonResponse({ isError: true, error: `Unknown endpoint: ${action}` }, 404);
        }
      }

      return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    } catch (err) {
      return jsonResponse({ isError: true, error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return htmlResponse("player");
    }
    if (request.method === "GET" && (url.pathname === "/watch" || url.pathname === "/spectator")) {
      return htmlResponse("watch");
    }
    if (request.method === "GET" && url.pathname === "/admin") {
      return htmlResponse("admin");
    }
    if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
      return new Response(MANIFEST_JSON, {
        status: 200,
        headers: {
          "Content-Type": "application/manifest+json; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
    const id = env.CHESS_ROOM.idFromName("default");
    const stub = env.CHESS_ROOM.get(id);
    return stub.fetch(request);
  },
};
