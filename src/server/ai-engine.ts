import { Chess } from "chess.js";
import type {
  AdminConfig,
  GameStateSnapshot,
  LocalDifficulty,
  PieceType,
} from "../shared/types.js";
import { banterLevelPromptRu, classifyAiMoveEvent, pickBanterLine } from "./banter.js";

const PIECE_VALUES: Record<PieceType, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 20000,
};

// Piece-square tables from White's perspective (rank 8 at index 0 .. rank 1 at index 7).
const PST_PAWN = [
  0, 0, 0, 0, 0, 0, 0, 0,
  50, 50, 50, 50, 50, 50, 50, 50,
  10, 10, 20, 30, 30, 20, 10, 10,
  5, 5, 10, 25, 25, 10, 5, 5,
  0, 0, 0, 20, 20, 0, 0, 0,
  5, -5, -10, 0, 0, -10, -5, 5,
  5, 10, 10, -20, -20, 10, 10, 5,
  0, 0, 0, 0, 0, 0, 0, 0,
];

const PST_KNIGHT = [
  -50, -40, -30, -30, -30, -30, -40, -50,
  -40, -20, 0, 0, 0, 0, -20, -40,
  -30, 0, 10, 15, 15, 10, 0, -30,
  -30, 5, 15, 20, 20, 15, 5, -30,
  -30, 0, 15, 20, 20, 15, 0, -30,
  -30, 5, 10, 15, 15, 10, 5, -30,
  -40, -20, 0, 5, 5, 0, -20, -40,
  -50, -40, -30, -30, -30, -30, -40, -50,
];

const PST_BISHOP = [
  -20, -10, -10, -10, -10, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 10, 10, 5, 0, -10,
  -10, 5, 5, 10, 10, 5, 5, -10,
  -10, 0, 10, 10, 10, 10, 0, -10,
  -10, 10, 10, 10, 10, 10, 10, -10,
  -10, 5, 0, 0, 0, 0, 5, -10,
  -20, -10, -10, -10, -10, -10, -10, -20,
];

const PST_ROOK = [
  0, 0, 0, 0, 0, 0, 0, 0,
  5, 10, 10, 10, 10, 10, 10, 5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  -5, 0, 0, 0, 0, 0, 0, -5,
  0, 0, 0, 5, 5, 0, 0, 0,
];

const PST_QUEEN = [
  -20, -10, -10, -5, -5, -10, -10, -20,
  -10, 0, 0, 0, 0, 0, 0, -10,
  -10, 0, 5, 5, 5, 5, 0, -10,
  -5, 0, 5, 5, 5, 5, 0, -5,
  0, 0, 5, 5, 5, 5, 0, -5,
  -10, 5, 5, 5, 5, 5, 0, -10,
  -10, 0, 5, 0, 0, 0, 0, -10,
  -20, -10, -10, -5, -5, -10, -10, -20,
];

const PST_KING = [
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -30, -40, -40, -50, -50, -40, -40, -30,
  -20, -30, -30, -40, -40, -30, -30, -20,
  -10, -20, -20, -20, -20, -20, -20, -10,
  20, 20, 0, 0, 0, 0, 20, 20,
  20, 30, 10, 0, 0, 10, 30, 20,
];

const PST_BY_TYPE: Record<PieceType, number[]> = {
  p: PST_PAWN,
  n: PST_KNIGHT,
  b: PST_BISHOP,
  r: PST_ROOK,
  q: PST_QUEEN,
  k: PST_KING,
};

function evaluateBoard(chess: Chess): number {
  if (chess.isCheckmate()) {
    return chess.turn() === "w" ? -100000 : 100000;
  }
  if (chess.isDraw()) return 0;

  let score = 0;
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const cell = board[r][c];
      if (!cell) continue;
      const base = PIECE_VALUES[cell.type];
      const idx = cell.color === "w" ? r * 8 + c : (7 - r) * 8 + c;
      const bonus = PST_BY_TYPE[cell.type][idx] ?? 0;
      score += cell.color === "w" ? base + bonus : -(base + bonus);
    }
  }
  return score;
}

function orderMoves(moves: ReturnType<Chess["moves"]> extends infer T ? T : never) {
  return [...(moves as Array<{ captured?: PieceType; promotion?: PieceType; san: string; from: string; to: string }>)].sort((a, b) => {
    const scoreA =
      (a.captured ? PIECE_VALUES[a.captured] * 10 : 0) +
      (a.promotion ? 800 : 0) +
      (a.san.includes("+") ? 120 : 0);
    const scoreB =
      (b.captured ? PIECE_VALUES[b.captured] * 10 : 0) +
      (b.promotion ? 800 : 0) +
      (b.san.includes("+") ? 120 : 0);
    return scoreB - scoreA;
  });
}

function minimax(
  chess: Chess,
  depth: number,
  alpha: number,
  beta: number,
  maximizingWhite: boolean,
): number {
  if (depth === 0 || chess.isGameOver()) {
    return evaluateBoard(chess);
  }

  const moves = orderMoves(chess.moves({ verbose: true }));
  if (maximizingWhite) {
    let best = -Infinity;
    for (const m of moves) {
      chess.move(m);
      const val = minimax(chess, depth - 1, alpha, beta, false);
      chess.undo();
      if (val > best) best = val;
      if (best > alpha) alpha = best;
      if (beta <= alpha) break;
    }
    return best;
  } else {
    let best = Infinity;
    for (const m of moves) {
      chess.move(m);
      const val = minimax(chess, depth - 1, alpha, beta, true);
      chess.undo();
      if (val < best) best = val;
      if (best < beta) beta = best;
      if (beta <= alpha) break;
    }
    return best;
  }
}

export function chooseLocalMove(fen: string, difficulty: LocalDifficulty): string {
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true });
  if (moves.length === 0) {
    throw new Error("No legal moves available.");
  }

  if (difficulty === "easy") {
    // Easy: prefer captures/checks sometimes, otherwise random with slight bias toward safe moves.
    const good = moves.filter((m) => m.captured || m.san.includes("+") || m.promotion);
    if (good.length > 0 && Math.random() < 0.45) {
      return good[Math.floor(Math.random() * good.length)].san;
    }
    return moves[Math.floor(Math.random() * moves.length)].san;
  }

  const depth = difficulty === "hard" ? 2 : 1; // +1 ply via root loop => depth 3 (hard) / depth 2 (medium)
  const maximizingWhite = chess.turn() === "w";
  const ordered = orderMoves(moves);

  let bestScore = maximizingWhite ? -Infinity : Infinity;
  const scored: Array<{ san: string; score: number }> = [];

  for (const m of ordered) {
    chess.move(m);
    const val = minimax(chess, depth, -Infinity, Infinity, !maximizingWhite);
    chess.undo();
    scored.push({ san: m.san, score: val });
    if (maximizingWhite && val > bestScore) bestScore = val;
    if (!maximizingWhite && val < bestScore) bestScore = val;
  }

  // Tiny randomness among near-equal moves so games stay varied.
  const tolerance = difficulty === "hard" ? 8 : 35;
  const top = scored.filter((s) =>
    maximizingWhite ? s.score >= bestScore - tolerance : s.score <= bestScore + tolerance,
  );
  return top[Math.floor(Math.random() * top.length)].san;
}

export interface AiDecision {
  move: string;
  banter?: string;
  latencyMs: number;
  usedFallback?: boolean;
  providerLabel: string;
}

function extractJsonObject(raw: string): { move?: string; banter?: string } | null {
  const trimmed = raw.trim();
  // Try direct JSON first
  try {
    const parsed = JSON.parse(trimmed) as { move?: string; banter?: string };
    if (parsed && typeof parsed === "object") return parsed;
  } catch {
    // Try extracting fenced or inline JSON
  }
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]) as { move?: string; banter?: string };
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeLegalMove(candidate: string | undefined, snapshot: GameStateSnapshot): string | null {
  if (!candidate) return null;
  const clean = candidate.trim().replace(/[`"'.,;!]/g, "");
  if (!clean) return null;

  const exactSan = snapshot.legalMoves.find((m) => m.san === clean);
  if (exactSan) return exactSan.san;

  const caseSan = snapshot.legalMoves.find(
    (m) => m.san.toLowerCase() === clean.toLowerCase() || m.san.replace(/[+#]/g, "") === clean.replace(/[+#]/g, ""),
  );
  if (caseSan) return caseSan.san;

  const uciMatch = snapshot.legalMoves.find((m) => m.uci.toLowerCase() === clean.toLowerCase());
  if (uciMatch) return uciMatch.san;

  return null;
}

function buildChessPrompt(snapshot: GameStateSnapshot, config: AdminConfig): { system: string; user: string } {
  const banterRule = config.banterEnabled && config.banterLevel !== "off"
    ? banterLevelPromptRu(config.banterLevel)
    : "Не добавляй шутки — верни пустую строку в поле banter.";

  const system = [
    config.systemPrompt.trim() || "Ты сильный и остроумный шахматный соперник.",
    banterRule,
    'Отвечай СТРОГО JSON-объектом без markdown-блоков: {"move":"<ход в SAN из списка легальных>","banter":"<короткий подкол на русском до 160 символов>"}',
  ].join("\n\n");

  const recentMoves = snapshot.history
    .slice(-16)
    .map((m) => (m.color === "w" ? `${m.moveNumber}. ${m.san}` : `${m.san}`))
    .join(" ");

  const user = [
    `Ты играешь за: ${snapshot.aiColor === "w" ? "белых" : "чёрных"}.`,
    `Текущий FEN: ${snapshot.fen}`,
    `Последний ход соперника: ${snapshot.lastMove?.san ?? "начало партии"}`,
    `История ходов: ${recentMoves || "(пока нет)"}`,
    `Материальный перевес (плюс = белые): ${snapshot.captured.materialAdvantage}`,
    `Легальные ходы (${snapshot.legalMoves.length}): ${snapshot.legalMoves.map((m) => m.san).join(", ")}`,
    "Выбери один из перечисленных легальных ходов.",
  ].join("\n");

  return { system, user };
}

async function callOpenAiCompatible(
  config: AdminConfig,
  system: string,
  user: string,
  timeoutMs = 25000,
): Promise<string> {
  const baseUrl = config.openaiBaseUrl.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.openaiApiKey.trim()) {
    headers.Authorization = `Bearer ${config.openaiApiKey.trim()}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model: config.openaiModel,
        temperature: config.temperature,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    const json = JSON.parse(text) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content || typeof content !== "string") {
      throw new Error("Пустой ответ от OpenAI-совместимого API.");
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

async function callAnthropic(
  config: AdminConfig,
  system: string,
  user: string,
  timeoutMs = 25000,
): Promise<string> {
  const baseUrl = config.anthropicBaseUrl.replace(/\/+$/, "");
  const endpoint = baseUrl.endsWith("/v1/messages") ? baseUrl : `${baseUrl}/v1/messages`;
  if (!config.anthropicApiKey.trim()) {
    throw new Error("Не указан API-ключ Anthropic.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": config.anthropicApiKey.trim(),
        "anthropic-version": "2023-06-01",
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: config.anthropicModel,
        max_tokens: 250,
        temperature: config.temperature,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 240)}`);
    }
    const json = JSON.parse(text) as {
      content?: Array<{ type?: string; text?: string }>;
    };
    const content = json.content?.find((c) => c.type === "text")?.text;
    if (!content) {
      throw new Error("Пустой ответ от Anthropic API.");
    }
    return content;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateAiDecision(
  snapshot: GameStateSnapshot,
  config: AdminConfig,
): Promise<AiDecision> {
  const started = Date.now();
  const providerLabel = config.aiDisplayName || config.provider;

  if (config.provider === "local" || config.provider === "mcp") {
    const move = chooseLocalMove(snapshot.fen, config.localDifficulty);
    return {
      move,
      latencyMs: Date.now() - started,
      providerLabel,
    };
  }

  const { system, user } = buildChessPrompt(snapshot, config);
  const raw =
    config.provider === "anthropic"
      ? await callAnthropic(config, system, user)
      : await callOpenAiCompatible(config, system, user);

  const parsed = extractJsonObject(raw);
  const moveCandidate = parsed?.move ?? raw.split(/\s+/)[0];
  const validMove = normalizeLegalMove(moveCandidate, snapshot);

  if (validMove) {
    const banterText =
      config.banterEnabled && config.banterLevel !== "off" && typeof parsed?.banter === "string"
        ? parsed.banter.trim().slice(0, 220)
        : undefined;
    return {
      move: validMove,
      banter: banterText || undefined,
      latencyMs: Date.now() - started,
      providerLabel,
    };
  }

  // Graceful fallback to local engine if the LLM hallucinated an illegal move.
  const fallbackMove = chooseLocalMove(snapshot.fen, "medium");
  return {
    move: fallbackMove,
    banter:
      config.banterEnabled && config.banterLevel !== "off"
        ? `Хотел схитрить с «${String(moveCandidate).slice(0, 12)}», но судья не разрешил — играю ${fallbackMove}!`
        : undefined,
    latencyMs: Date.now() - started,
    usedFallback: true,
    providerLabel,
  };
}

export function buildAutoBanterForAiMove(
  afterSnapshot: GameStateSnapshot,
  playedSan: string,
  captured: PieceType | undefined,
  promotion: PieceType | undefined,
  materialBeforeForAi: number,
  config: AdminConfig,
): string | null {
  if (!config.banterEnabled || config.banterLevel === "off") return null;
  const event = classifyAiMoveEvent(
    afterSnapshot,
    { san: playedSan, captured, promotion },
    materialBeforeForAi,
  );
  return pickBanterLine(event, config.banterLevel, afterSnapshot.banter);
}

export async function generateStandaloneBanter(
  snapshot: GameStateSnapshot,
  config: AdminConfig,
): Promise<string> {
  if (config.provider === "openai_compatible" || config.provider === "anthropic") {
    try {
      const system = [
        banterLevelPromptRu(config.banterLevel === "off" ? "sarcastic" : config.banterLevel),
        "Напиши один короткий остроумный комментарий / подкол по текущей шахматной позиции на русском языке (1 предложение, до 160 символов, без кавычек).",
      ].join("\n");
      const user = `FEN: ${snapshot.fen}\nПоследний ход: ${snapshot.lastMove?.san ?? "начало"}\nСтатус: ${snapshot.statusText}\nМатериальный перевес (плюс = белые): ${snapshot.captured.materialAdvantage}`;
      const raw =
        config.provider === "anthropic"
          ? await callAnthropic(config, system, user, 15000)
          : await callOpenAiCompatible(config, system, user, 15000);
      const parsed = extractJsonObject(raw);
      const text = (parsed?.banter ?? raw).trim().replace(/^["«]|["»]$/g, "").slice(0, 220);
      if (text) return text;
    } catch {
      // Fall back to built-in banter library below.
    }
  }

  const fallbackLevel = config.banterLevel === "off" ? "sarcastic" : config.banterLevel;
  const event =
    snapshot.history.length === 0
      ? "game_start"
      : snapshot.inCheck
        ? "check"
        : snapshot.status === "checkmate"
          ? snapshot.winner === snapshot.aiColor
            ? "checkmate_ai_win"
            : "checkmate_human_win"
          : "general_move";
  return pickBanterLine(event, fallbackLevel, snapshot.banter) ?? "Думаю над следующей ловушкой!";
}

export async function testAiProvider(config: AdminConfig): Promise<{
  ok: boolean;
  latencyMs: number;
  detail: string;
}> {
  const started = Date.now();
  if (config.provider === "mcp") {
    return {
      ok: true,
      latencyMs: 0,
      detail: "Режим внешнего MCP-агента активен. Ходы принимаются через инструмент make_move.",
    };
  }
  if (config.provider === "local") {
    const move = chooseLocalMove(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      config.localDifficulty,
    );
    return {
      ok: true,
      latencyMs: Date.now() - started,
      detail: `Локальный бот (${config.localDifficulty}) готов. Пробный ход: ${move}`,
    };
  }

  const system = 'Отвечай строго словом OK.';
  const user = "ping";
  const reply =
    config.provider === "anthropic"
      ? await callAnthropic(config, system, user, 15000)
      : await callOpenAiCompatible(config, system, user, 15000);
  return {
    ok: true,
    latencyMs: Date.now() - started,
    detail: `Подключение успешно! Модель ответила: ${reply.trim().slice(0, 80)}`,
  };
}
