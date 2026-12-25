import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  AdminAuthStatus,
  AiProviderType,
  AiRunnerStatus,
  BanterAuthor,
  BanterEntry,
  BanterLevel,
  Color,
  GameStateSnapshot,
  HumanColorSetting,
  LegalMoveSummary,
  LocalDifficulty,
  PieceType,
  PublicAdminConfig,
  ViewMode,
} from "../shared/types.js";
import { getPieceSvg, PIECE_UNICODE } from "./pieces.js";

declare global {
  interface Window {
    __CHESS_WEB_MODE__?: boolean;
    __CHESS_VIEW_MODE__?: ViewMode;
  }
}

const isWebMode = Boolean(window.__CHESS_WEB_MODE__);
const viewMode: ViewMode = window.__CHESS_VIEW_MODE__ ?? "player";

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"];

interface PendingPromotion {
  from: string;
  to: string;
  color: Color;
}

type AdminTab = "board" | "ai" | "chat" | "game" | "security";

interface UiState {
  snapshot: GameStateSnapshot | null;
  runner: AiRunnerStatus | null;
  adminConfig: PublicAdminConfig | null;
  adminAuth: AdminAuthStatus | null;
  authError: string | null;
  authBusy: boolean;
  adminTab: AdminTab;
  adminDraft: {
    provider: AiProviderType;
    aiDisplayName: string;
    localDifficulty: LocalDifficulty;
    openaiBaseUrl: string;
    openaiModel: string;
    openaiApiKey: string;
    anthropicBaseUrl: string;
    anthropicModel: string;
    anthropicApiKey: string;
    systemPrompt: string;
    temperature: number;
    autoReply: boolean;
    banterEnabled: boolean;
    banterLevel: BanterLevel;
    banterOnHumanMoves: boolean;
  } | null;
  selectedSquare: string | null;
  flipped: boolean;
  flippedManually: boolean;
  pendingPromo: PendingPromotion | null;
  autoSendToAi: boolean;
  freePlay: boolean;
  busy: boolean;
  showNewGameForm: boolean;
  newGameColor: HumanColorSetting;
  newGameFen: string;
  confirmResign: boolean;
  errorText: string | null;
  infoText: string | null;
  testResult: { ok: boolean; text: string } | null;
  banterInput: string;
  adminBanterAuthor: BanterAuthor;
  canSendMessage: boolean;
  canCallServer: boolean;
}

const state: UiState = {
  snapshot: null,
  runner: null,
  adminConfig: null,
  adminAuth: null,
  authError: null,
  authBusy: false,
  adminTab: "board",
  adminDraft: null,
  selectedSquare: null,
  flipped: false,
  flippedManually: false,
  pendingPromo: null,
  autoSendToAi: true,
  freePlay: false,
  busy: false,
  showNewGameForm: false,
  newGameColor: "white",
  newGameFen: "",
  confirmResign: false,
  errorText: null,
  infoText: null,
  testResult: null,
  banterInput: "",
  adminBanterAuthor: "ai",
  canSendMessage: false,
  canCallServer: true,
};

const app = new App({ name: "MCP Chess", version: "1.1.0" }, {});
const root = document.getElementById("app") as HTMLElement;

let pollTimer: number | null = null;
let pollInFlight = false;
let toastTimer: number | null = null;
let lastScrolledPly = -1;
let lastBanterCount = -1;
let adminMounted = false;
let activeDrag: {
  from: string;
  pointerId: number;
  startX: number;
  startY: number;
  started: boolean;
  ghost: HTMLElement | null;
  hoverSquare: string | null;
} | null = null;

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showInfo(msg: string) {
  state.infoText = msg;
  state.errorText = null;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  renderCurrentView();
  toastTimer = window.setTimeout(() => {
    state.infoText = null;
    renderCurrentView();
  }, 3500);
}

function showError(msg: string) {
  state.errorText = msg;
  state.infoText = null;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  renderCurrentView();
  toastTimer = window.setTimeout(() => {
    state.errorText = null;
    renderCurrentView();
  }, 5500);
}

function isGameStateSnapshot(data: unknown): data is GameStateSnapshot {
  return (
    Boolean(data) &&
    typeof data === "object" &&
    "fen" in (data as Record<string, unknown>) &&
    "board" in (data as Record<string, unknown>) &&
    "legalMoves" in (data as Record<string, unknown>)
  );
}

function applySnapshot(snap: GameStateSnapshot, runner?: AiRunnerStatus | null) {
  const isNewGame = !state.snapshot || state.snapshot.gameId !== snap.gameId;
  state.snapshot = { ...snap, banter: Array.isArray(snap.banter) ? snap.banter : [] };
  if (runner !== undefined) state.runner = runner;
  if (isNewGame && !state.flippedManually) {
    state.flipped = snap.humanColor === "b" && viewMode === "player";
  }
  if (isNewGame) {
    state.selectedSquare = null;
    state.pendingPromo = null;
    state.confirmResign = false;
  } else if (state.selectedSquare) {
    const stillLegal = getLegalMovesFrom(state.selectedSquare).length > 0;
    if (!stillLegal) state.selectedSquare = null;
  }
  renderCurrentView();
}

function syncAdminDraftFromConfig(cfg: PublicAdminConfig) {
  state.adminConfig = cfg;
  state.adminDraft = {
    provider: cfg.provider,
    aiDisplayName: cfg.aiDisplayName,
    localDifficulty: cfg.localDifficulty,
    openaiBaseUrl: cfg.openaiBaseUrl,
    openaiModel: cfg.openaiModel,
    openaiApiKey: "",
    anthropicBaseUrl: cfg.anthropicBaseUrl,
    anthropicModel: cfg.anthropicModel,
    anthropicApiKey: "",
    systemPrompt: cfg.systemPrompt,
    temperature: cfg.temperature,
    autoReply: cfg.autoReply,
    banterEnabled: cfg.banterEnabled,
    banterLevel: cfg.banterLevel,
    banterOnHumanMoves: cfg.banterOnHumanMoves,
  };
}

function canMoveSide(color: Color): boolean {
  if (viewMode !== "player") return false;
  const s = state.snapshot;
  if (!s || s.status !== "active") return false;
  if (state.freePlay) return s.turn === color;
  return s.turn === s.humanColor && color === s.humanColor;
}

function getLegalMovesFrom(square: string): LegalMoveSummary[] {
  if (viewMode !== "player") return [];
  const s = state.snapshot;
  if (!s || s.status !== "active") return [];
  if (!state.freePlay && s.turn !== s.humanColor) return [];
  return s.legalMoves.filter((m) => m.from === square);
}

function getSquarePiece(square: string): { color: Color; type: PieceType } | null {
  const s = state.snapshot;
  if (!s) return null;
  const fileIdx = FILES.indexOf(square[0]);
  const rankIdx = RANKS.indexOf(square[1]);
  if (fileIdx < 0 || rankIdx < 0) return null;
  const cell = s.board[rankIdx]?.[fileIdx];
  return cell ? { color: cell.color, type: cell.type } : null;
}

async function apiJson<T>(path: string, method: "GET" | "POST" = "POST", body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const payload = (await res.json()) as {
    isError?: boolean;
    error?: string;
    authRequired?: boolean;
    passwordConfigured?: boolean;
  } & T;
  if (res.status === 401 && payload.authRequired && viewMode === "admin") {
    state.adminAuth = {
      passwordConfigured: payload.passwordConfigured ?? true,
      authenticated: false,
    };
    state.adminDraft = null;
    adminMounted = false;
    state.authError = payload.error ?? "Требуется вход администратора.";
    renderCurrentView();
    throw new Error(state.authError);
  }
  if (!res.ok || payload.isError) {
    throw new Error(payload.error ?? `HTTP ${res.status}`);
  }
  return payload;
}

async function callAppTool(name: string, args: Record<string, unknown>) {
  if (isWebMode) {
    const payload = await apiJson<{ structuredContent?: unknown; runner?: AiRunnerStatus }>(
      `/api/${encodeURIComponent(name)}`,
      "POST",
      args,
    );
    if (payload.runner) state.runner = payload.runner;
    return payload.structuredContent;
  }

  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError) {
    const errText =
      result.content?.find((c) => c.type === "text")?.text ?? "Ошибка выполнения действия.";
    throw new Error(errText.replace(/^Error:\s*/i, ""));
  }
  return result.structuredContent;
}

async function notifyAiOfHumanMove(snap: GameStateSnapshot, playedSan: string) {
  if (!state.canSendMessage) return;
  const lastMove = snap.lastMove;
  const moveLabel = lastMove ? `${lastMove.san} (${lastMove.uci})` : playedSan;
  const msg =
    snap.status === "active"
      ? `Я сходил: ${moveLabel}. Твой ход! Сделай ход через make_move (можно с полем comment для короткого подкола).`
      : `Я сходил: ${moveLabel}. Партия завершена: ${snap.statusText}`;

  try {
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: msg }],
    });
  } catch (err) {
    showError(`Не удалось отправить ход в чат: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function executeMove(from: string, to: string, promotion?: PieceType) {
  const s = state.snapshot;
  if (!s || state.busy) return;

  if (!promotion) {
    const matches = s.legalMoves.filter((m) => m.from === from && m.to === to);
    if (matches.length === 0) return;
    if (matches.some((m) => m.promotion)) {
      const piece = getSquarePiece(from);
      if (piece) {
        state.pendingPromo = { from, to, color: piece.color };
        state.selectedSquare = null;
        renderCurrentView();
        return;
      }
    }
  }

  state.busy = true;
  state.pendingPromo = null;
  state.selectedSquare = null;
  state.confirmResign = false;
  renderCurrentView();

  try {
    const data = await callAppTool("app_make_move", {
      from,
      to,
      promotion,
      freePlay: state.freePlay,
    });
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
      const playedSan = data.lastMove?.san ?? `${from}${to}`;
      if (state.autoSendToAi && !state.freePlay && state.canSendMessage) {
        await notifyAiOfHumanMove(data, playedSan);
      }
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleNewGame() {
  if (state.busy) return;
  state.busy = true;
  state.errorText = null;
  renderCurrentView();
  try {
    const args: Record<string, unknown> = { humanColor: state.newGameColor };
    if (state.newGameFen.trim()) args.fen = state.newGameFen.trim();
    const data = await callAppTool("app_new_game", args);
    if (isGameStateSnapshot(data)) {
      state.flippedManually = false;
      state.showNewGameForm = false;
      state.newGameFen = "";
      applySnapshot(data);
      showInfo("Новая партия начата!");
      if (
        state.autoSendToAi &&
        !state.freePlay &&
        state.canSendMessage &&
        data.turn === data.aiColor
      ) {
        await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: "Я начал новую шахматную партию и играю чёрными. Твой первый ход белыми! Вызови make_move.",
            },
          ],
        });
      }
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleUndo() {
  if (state.busy || !state.snapshot) return;
  state.busy = true;
  renderCurrentView();
  try {
    const s = state.snapshot;
    const plies =
      viewMode === "player" &&
      !state.freePlay &&
      s.status === "active" &&
      s.turn === s.humanColor &&
      s.history.length >= 2
        ? 2
        : 1;
    const data = await callAppTool("app_undo_move", { plies });
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
      showInfo(`Отменено полуходов: ${plies}`);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleResign(side: "human" | "ai" = "human") {
  if (state.busy) return;
  state.busy = true;
  state.confirmResign = false;
  renderCurrentView();
  try {
    if (viewMode === "admin" && isWebMode) {
      const res = await apiJson<{ snapshot: GameStateSnapshot }>("/api/admin/resign", "POST", { side });
      applySnapshot(res.snapshot);
      showInfo(side === "human" ? "Белые/игрок сдались." : "ИИ сдался.");
    } else {
      const data = await callAppTool("app_resign", {});
      if (isGameStateSnapshot(data)) applySnapshot(data);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleOfferDraw() {
  if (state.busy) return;
  state.busy = true;
  renderCurrentView();
  try {
    if (viewMode === "admin" && isWebMode) {
      const res = await apiJson<{ snapshot: GameStateSnapshot }>("/api/admin/force-draw", "POST", {});
      applySnapshot(res.snapshot);
      showInfo("Зафиксирована ничья.");
      return;
    }
    const data = await callAppTool("app_offer_draw", {});
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
      if (data.status === "draw_agreement") {
        showInfo("Ничья по соглашению!");
      } else {
        showInfo("Предложение ничьей отправлено.");
        if (state.autoSendToAi && state.canSendMessage) {
          await app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: "Я предлагаю ничью в текущей шахматной партии. Можешь принять через offer_draw или отклонить через decline_draw.",
              },
            ],
          });
        }
      }
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleDeclineDraw() {
  if (state.busy) return;
  state.busy = true;
  renderCurrentView();
  try {
    const data = await callAppTool("app_decline_draw", {});
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
      showInfo("Предложение ничьей отклонено.");
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleSendPlayerComment(text: string) {
  const clean = text.trim();
  if (!clean || state.busy) return;
  state.busy = true;
  try {
    const data = await callAppTool("app_send_comment", { text: clean });
    state.banterInput = "";
    if (isGameStateSnapshot(data)) applySnapshot(data);
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    renderCurrentView();
  }
}

async function handleNudgeAi() {
  if (!state.snapshot || !state.canSendMessage) return;
  const s = state.snapshot;
  const last = s.lastMove ? ` Последний ход: ${s.lastMove.san}.` : "";
  try {
    await app.sendMessage({
      role: "user",
      content: [
        {
          type: "text",
          text: `Твой ход в шахматной партии (${s.aiColor === "w" ? "белые" : "чёрные"}).${last} Вызови инструмент make_move (с comment, если хочешь подколоть).`,
        },
      ],
    });
    showInfo("Запрос хода отправлен ИИ.");
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  }
}

async function copyText(label: string, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    showInfo(`${label} скопирован.`);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      showInfo(`${label} скопирован.`);
    } catch {
      showError(`Не удалось скопировать ${label}.`);
    }
    ta.remove();
  }
}

function squareFromPoint(clientX: number, clientY: number): string | null {
  const board = root.querySelector(".board") as HTMLElement | null;
  if (!board) return null;
  const rect = board.getBoundingClientRect();
  if (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return null;
  }
  const col = Math.min(7, Math.max(0, Math.floor(((clientX - rect.left) / rect.width) * 8)));
  const row = Math.min(7, Math.max(0, Math.floor(((clientY - rect.top) / rect.height) * 8)));
  const file = state.flipped ? FILES[7 - col] : FILES[col];
  const rank = state.flipped ? RANKS[7 - row] : RANKS[row];
  return `${file}${rank}`;
}

function cleanupDrag() {
  if (activeDrag?.ghost) activeDrag.ghost.remove();
  if (activeDrag?.hoverSquare) {
    root
      .querySelector(`.square[data-square="${activeDrag.hoverSquare}"]`)
      ?.classList.remove("drag-over");
  }
  if (activeDrag?.from) {
    root
      .querySelector(`.square[data-square="${activeDrag.from}"] .piece`)
      ?.classList.remove("dragging-source");
  }
  activeDrag = null;
}

function onSquarePointerDown(e: PointerEvent, square: string) {
  if (viewMode !== "player" || e.button !== 0 || state.busy || state.pendingPromo) return;
  const s = state.snapshot;
  if (!s) return;

  const piece = getSquarePiece(square);

  if (state.selectedSquare && state.selectedSquare !== square) {
    const legal = getLegalMovesFrom(state.selectedSquare);
    if (legal.some((m) => m.to === square)) {
      void executeMove(state.selectedSquare, square);
      return;
    }
  }

  if (piece && canMoveSide(piece.color)) {
    e.preventDefault();
    if (state.selectedSquare === square) {
      state.selectedSquare = null;
      renderCurrentView();
      return;
    }
    state.selectedSquare = square;
    renderCurrentView();

    activeDrag = {
      from: square,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      started: false,
      ghost: null,
      hoverSquare: null,
    };
  } else {
    state.selectedSquare = null;
    renderCurrentView();
  }
}

window.addEventListener("pointermove", (e: PointerEvent) => {
  if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
  const dx = e.clientX - activeDrag.startX;
  const dy = e.clientY - activeDrag.startY;

  if (!activeDrag.started && Math.hypot(dx, dy) > 5) {
    activeDrag.started = true;
    const piece = getSquarePiece(activeDrag.from);
    const board = root.querySelector(".board") as HTMLElement | null;
    if (piece && board) {
      const sqSize = board.getBoundingClientRect().width / 8;
      const ghost = document.createElement("div");
      ghost.className = "drag-ghost";
      ghost.style.width = `${sqSize * 0.95}px`;
      ghost.style.height = `${sqSize * 0.95}px`;
      ghost.innerHTML = getPieceSvg(piece.color, piece.type);
      document.body.appendChild(ghost);
      activeDrag.ghost = ghost;
      root
        .querySelector(`.square[data-square="${activeDrag.from}"] .piece`)
        ?.classList.add("dragging-source");
    }
  }

  if (activeDrag.started && activeDrag.ghost) {
    activeDrag.ghost.style.left = `${e.clientX}px`;
    activeDrag.ghost.style.top = `${e.clientY}px`;
    const sq = squareFromPoint(e.clientX, e.clientY);
    if (sq !== activeDrag.hoverSquare) {
      if (activeDrag.hoverSquare) {
        root
          .querySelector(`.square[data-square="${activeDrag.hoverSquare}"]`)
          ?.classList.remove("drag-over");
      }
      if (sq) {
        root.querySelector(`.square[data-square="${sq}"]`)?.classList.add("drag-over");
      }
      activeDrag.hoverSquare = sq;
    }
  }
});

window.addEventListener("pointerup", (e: PointerEvent) => {
  if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
  const drag = activeDrag;
  if (drag.started) {
    const targetSq = squareFromPoint(e.clientX, e.clientY);
    cleanupDrag();
    if (targetSq && targetSq !== drag.from) {
      const legal = getLegalMovesFrom(drag.from);
      if (legal.some((m) => m.to === targetSq)) {
        void executeMove(drag.from, targetSq);
      }
    }
  } else {
    cleanupDrag();
  }
});

window.addEventListener("pointercancel", () => cleanupDrag());

function providerShortLabel(provider: AiProviderType | undefined): string {
  switch (provider) {
    case "local":
      return "Локальный бот";
    case "openai_compatible":
      return "OpenAI API";
    case "anthropic":
      return "Claude API";
    default:
      return "MCP Агент";
  }
}

function renderTopbar(): string {
  if (!isWebMode) return "";
  const r = state.runner;
  const dotCls = r?.thinking ? "thinking" : r?.lastError ? "error" : "";
  const pillText = r?.thinking
    ? `${r.aiDisplayName} думает…`
    : r?.aiDisplayName || state.snapshot?.aiName || "MCP ИИ";

  if (viewMode === "watch") {
    return `
      <div class="topbar" id="topbar">
        <div class="topbar-brand">
          <span>👁 Наблюдатель</span>
          <span class="mode-badge watch">только чтение</span>
          <span class="ai-pill" title="${esc(providerShortLabel(r?.provider))}">
            <span class="status-dot ${dotCls}"></span>
            <span>${esc(pillText)}</span>
          </span>
        </div>
        <nav class="topbar-nav">
          <a href="/" class="nav-link">Играть</a>
          <a href="/watch" class="nav-link active watch-active">Эфир</a>
        </nav>
      </div>
    `;
  }

  if (viewMode === "admin") {
    const logoutBtn = state.adminAuth?.authenticated
      ? `<button class="nav-link subtle" id="adm-logout-btn" type="button" title="Выйти">Выйти</button>`
      : "";
    return `
      <div class="topbar" id="topbar">
        <div class="topbar-brand">
          <span>🛡 Админка</span>
          <span class="mode-badge admin">защищено</span>
          <span class="ai-pill" title="${esc(providerShortLabel(r?.provider))}">
            <span class="status-dot ${dotCls}"></span>
            <span>${esc(pillText)}</span>
          </span>
        </div>
        <nav class="topbar-nav">
          <a href="/" class="nav-link">Играть</a>
          <a href="/watch" class="nav-link">Наблюдатель</a>
          <a href="/admin" class="nav-link active admin-active">Админ</a>
          ${logoutBtn}
        </nav>
      </div>
    `;
  }

  return `
    <div class="topbar" id="topbar">
      <div class="topbar-brand">
        <span>♟ MCP Chess</span>
        <span class="ai-pill" title="${esc(providerShortLabel(r?.provider))}">
          <span class="status-dot ${dotCls}"></span>
          <span>${esc(pillText)}</span>
        </span>
      </div>
      <nav class="topbar-nav">
        <a href="/" class="nav-link active">Играть</a>
        <a href="/watch" class="nav-link">Наблюдатель</a>
        <a href="/admin" class="nav-link subtle" title="Вход администратора">🔒</a>
      </nav>
    </div>
  `;
}

function statusRu(s: GameStateSnapshot): { title: string; subtitle: string; cls: string } {
  const humanWord = s.humanColor === "w" ? "белые" : "чёрные";
  const aiWord = s.aiColor === "w" ? "белые" : "чёрные";
  const aiLabel = esc(s.aiName || state.runner?.aiDisplayName || "ИИ");
  if (s.status === "checkmate") {
    const youWon = s.winner === s.humanColor;
    return {
      title: youWon
        ? viewMode === "player" ? "Мат! Вы победили" : "Мат! Победил игрок"
        : `Мат! Победил ${aiLabel}`,
      subtitle: `${s.winner === "w" ? "Белые" : "Чёрные"} поставили мат`,
      cls: "gameover",
    };
  }
  if (s.status === "stalemate") {
    return { title: "Ничья — пат", subtitle: "Нет легальных ходов", cls: "gameover" };
  }
  if (s.status === "draw_threefold") {
    return { title: "Ничья", subtitle: "Троекратное повторение позиции", cls: "gameover" };
  }
  if (s.status === "draw_insufficient") {
    return { title: "Ничья", subtitle: "Недостаточно фигур для мата", cls: "gameover" };
  }
  if (s.status === "draw_fifty_moves") {
    return { title: "Ничья", subtitle: "Правило 50 ходов", cls: "gameover" };
  }
  if (s.status === "draw_agreement") {
    return { title: "Ничья", subtitle: "По обоюдному согласию", cls: "gameover" };
  }
  if (s.status === "resigned") {
    const humanWon = s.winner === s.humanColor;
    return {
      title: humanWon ? `Победа игрока! ${aiLabel} сдался` : "Игрок сдался",
      subtitle: `Партия #${s.gameId} окончена`,
      cls: "gameover",
    };
  }
  if (s.drawOfferBy === "ai") {
    return {
      title: `${aiLabel} предлагает ничью`,
      subtitle: "Примите или отклоните предложение",
      cls: "draw-offer",
    };
  }

  const yourTurn = s.turn === s.humanColor;
  if (viewMode !== "player") {
    const who = yourTurn ? `Игрок (${humanWord})` : `${aiLabel} (${aiWord})`;
    return {
      title: s.inCheck ? `Шах! Ходит ${who}` : `Ходит ${who}`,
      subtitle: state.runner?.thinking ? `${aiLabel} обдумывает ход…` : `Партия #${s.gameId}`,
      cls: s.inCheck ? "check" : "",
    };
  }

  const title = yourTurn
    ? s.inCheck ? "Шах! Ваш ход" : "Ваш ход"
    : s.inCheck ? `Шах! Ход ${aiLabel}` : state.runner?.thinking ? `${aiLabel} думает…` : `Ход ${aiLabel}`;
  const subtitle = state.freePlay
    ? `Свободный режим — ход ${s.turn === "w" ? "белых" : "чёрных"}`
    : yourTurn
      ? `Вы играете за ${humanWord}`
      : `Ожидаем ответ (${aiWord})`;
  return { title, subtitle, cls: s.inCheck ? "check" : "" };
}

function renderPlayerBar(side: Color, s: GameStateSnapshot): string {
  const isHuman = side === s.humanColor;
  const isTurn = s.status === "active" && s.turn === side;
  const label = isHuman ? (viewMode === "player" ? "Вы" : "Игрок") : s.aiName || state.runner?.aiDisplayName || "ИИ";
  const colorLabel = side === "w" ? "Белые" : "Чёрные";

  const opp: Color = side === "w" ? "b" : "w";
  const capturedList = s.captured[opp];
  const adv = s.captured.materialAdvantage;
  const showAdv = (side === "w" && adv > 0) || (side === "b" && adv < 0);

  const capHtml = capturedList
    .map((p) => `<span title="${p}">${PIECE_UNICODE[`${opp}${p}`]}</span>`)
    .join("");
  const advHtml = showAdv ? `<span class="mat-adv">+${Math.abs(adv)}</span>` : "";

  return `
    <div class="player-bar ${isTurn ? "active-turn" : ""}">
      <div class="player-identity">
        <span class="color-dot ${side}"></span>
        <span class="player-name">${esc(label)}</span>
        <span class="player-badge ${isTurn ? "turn" : ""}">${isTurn ? "Ход" : colorLabel}</span>
      </div>
      <div class="captured-strip">${capHtml}${advHtml}</div>
    </div>
  `;
}

function renderBoardHtml(s: GameStateSnapshot, readonly: boolean): string {
  const legalTargets = new Map<string, boolean>();
  if (!readonly && state.selectedSquare) {
    for (const m of getLegalMovesFrom(state.selectedSquare)) {
      legalTargets.set(m.to, legalTargets.get(m.to) || m.capture);
    }
  }

  let boardHtml = "";
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const rankIdx = state.flipped ? 7 - r : r;
      const fileIdx = state.flipped ? 7 - c : c;
      const square = `${FILES[fileIdx]}${RANKS[rankIdx]}`;
      const isLight = (fileIdx + rankIdx) % 2 === 0;
      const isLastMove = s.lastMove && (s.lastMove.from === square || s.lastMove.to === square);
      const isSelected = !readonly && state.selectedSquare === square;
      const isInCheck = s.checkedKingSquare === square;
      const cell = s.board[rankIdx]?.[fileIdx];

      const classes = ["square", isLight ? "light" : "dark"];
      if (readonly) classes.push("readonly");
      if (isLastMove) classes.push("last-move");
      if (isSelected) classes.push("selected");
      if (isInCheck) classes.push("in-check");

      const coordRank = c === 0 ? `<span class="coord-rank">${RANKS[rankIdx]}</span>` : "";
      const coordFile = r === 7 ? `<span class="coord-file">${FILES[fileIdx]}</span>` : "";
      const pieceHtml = cell ? `<div class="piece">${getPieceSvg(cell.color, cell.type)}</div>` : "";

      let indicatorHtml = "";
      if (legalTargets.has(square)) {
        const isCapture = legalTargets.get(square) || Boolean(cell);
        indicatorHtml = isCapture ? `<div class="legal-ring"></div>` : `<div class="legal-dot"></div>`;
      }

      boardHtml += `<div class="${classes.join(" ")}" data-square="${square}">${coordRank}${coordFile}${pieceHtml}${indicatorHtml}</div>`;
    }
  }
  return boardHtml;
}

function renderMovesTable(s: GameStateSnapshot): string {
  if (s.history.length === 0) return `<div class="empty-moves">Ходов пока нет</div>`;

  const rows: Array<{ num: number; w?: string; wPly?: number; b?: string; bPly?: number }> = [];
  for (const m of s.history) {
    let row = rows.find((r) => r.num === m.moveNumber);
    if (!row) {
      row = { num: m.moveNumber };
      rows.push(row);
    }
    if (m.color === "w") {
      row.w = m.san;
      row.wPly = m.ply;
    } else {
      row.b = m.san;
      row.bPly = m.ply;
    }
  }

  const lastPly = s.history[s.history.length - 1].ply;
  const body = rows
    .map(
      (r) => `
      <tr>
        <td class="move-num">${r.num}.</td>
        <td class="move-cell ${r.wPly === lastPly ? "latest" : ""}">${r.w ?? "…"}</td>
        <td class="move-cell ${r.bPly === lastPly ? "latest" : ""}">${r.b ?? ""}</td>
      </tr>`,
    )
    .join("");
  return `<table class="moves-table"><tbody>${body}</tbody></table>`;
}

function renderBanterMessages(entries: BanterEntry[]): string {
  if (entries.length === 0) {
    return `<div class="empty-moves">Пока тишина — подколы появятся по ходу партии</div>`;
  }
  return entries
    .map((b) => {
      const time = b.timestamp ? b.timestamp.slice(11, 16) : "";
      const plyNote = b.movePly ? ` • ход ${Math.ceil(b.movePly / 2)}` : "";
      return `
        <div class="banter-msg author-${esc(b.author)}">
          <div class="banter-msg-head">
            <span>${esc(b.senderName)}${plyNote}</span>
            <span>${esc(time)}</span>
          </div>
          <div>${esc(b.text)}</div>
        </div>
      `;
    })
    .join("");
}

function latestAiBanter(s: GameStateSnapshot): BanterEntry | null {
  for (let i = s.banter.length - 1; i >= 0; i--) {
    if (s.banter[i].author === "ai") return s.banter[i];
  }
  return null;
}

function materialBarPercent(adv: number): number {
  const clamped = Math.max(-15, Math.min(15, adv));
  return Math.round(50 + (clamped / 15) * 45);
}

function bindBoardAndCommon(s: GameStateSnapshot, readonly: boolean) {
  if (!readonly) {
    root.querySelectorAll<HTMLElement>(".square").forEach((el) => {
      const sq = el.dataset.square;
      if (!sq) return;
      el.addEventListener("pointerdown", (e) => onSquarePointerDown(e, sq));
    });

    root.querySelectorAll<HTMLElement>(".promo-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pt = btn.dataset.promo as PieceType | undefined;
        if (pt && state.pendingPromo) {
          const { from, to } = state.pendingPromo;
          void executeMove(from, to, pt);
        }
      });
    });

    root.querySelector("#promo-overlay")?.addEventListener("click", (e) => {
      if (e.target === e.currentTarget) {
        state.pendingPromo = null;
        renderCurrentView();
      }
    });
  }

  root.querySelector("#btn-flip")?.addEventListener("click", () => {
    state.flipped = !state.flipped;
    state.flippedManually = true;
    renderCurrentView();
  });
  root.querySelector("#btn-copy-pgn")?.addEventListener("click", () => void copyText("PGN", s.pgn));
  root.querySelector("#btn-copy-fen")?.addEventListener("click", () => void copyText("FEN", s.fen));
}

function syncAutoScroll(s: GameStateSnapshot) {
  const movesScroll = root.querySelector("#moves-scroll");
  if (movesScroll && s.history.length !== lastScrolledPly) {
    movesScroll.scrollTop = movesScroll.scrollHeight;
    lastScrolledPly = s.history.length;
  }
  const banterFeed = root.querySelector("#banter-feed");
  if (banterFeed && s.banter.length !== lastBanterCount) {
    banterFeed.scrollTop = banterFeed.scrollHeight;
    lastBanterCount = s.banter.length;
  }
}

function renderPlayerView() {
  const s = state.snapshot;
  if (!s) {
    root.innerHTML = `${renderTopbar()}<div class="loading-state">Ожидание состояния партии…</div>`;
    return;
  }

  const topColor: Color = state.flipped ? "w" : "b";
  const bottomColor: Color = state.flipped ? "b" : "w";
  const topIsAi = topColor === s.aiColor;
  const lastTaunt = latestAiBanter(s);

  const promoOverlay = state.pendingPromo
    ? `<div class="overlay" id="promo-overlay">
        <div class="promo-card">
          <div class="promo-title">Выберите фигуру для превращения</div>
          <div class="promo-grid">
            ${(["q", "r", "b", "n"] as PieceType[])
              .map(
                (pt) =>
                  `<button class="promo-btn" data-promo="${pt}" type="button">${getPieceSvg(
                    state.pendingPromo!.color,
                    pt,
                  )}</button>`,
              )
              .join("")}
          </div>
        </div>
      </div>`
    : "";

  const st = statusRu(s);
  const canNudgeAi =
    state.canSendMessage && s.status === "active" && s.turn === s.aiColor && !state.freePlay;

  const drawOfferActions =
    s.status === "active" && s.drawOfferBy === "ai"
      ? `<div class="inline-confirm" style="margin-top:6px;">
          <button class="btn btn-primary" id="btn-accept-draw" type="button">Принять ничью</button>
          <button class="btn" id="btn-decline-draw" type="button">Отклонить</button>
        </div>`
      : "";

  const resignControl = state.confirmResign
    ? `<div class="inline-confirm btn-full">
        <button class="btn btn-danger" id="btn-resign-yes" type="button">Точно сдаться?</button>
        <button class="btn" id="btn-resign-no" type="button">Отмена</button>
      </div>`
    : `<button class="btn btn-danger" id="btn-resign" type="button" ${
        s.status !== "active" || state.busy ? "disabled" : ""
      }>Сдаться</button>`;

  const newGameForm = state.showNewGameForm
    ? `<div class="new-game-form">
        <div class="radio-row">
          <button class="radio-chip ${state.newGameColor === "white" ? "selected" : ""}" data-color="white" type="button">Белые</button>
          <button class="radio-chip ${state.newGameColor === "black" ? "selected" : ""}" data-color="black" type="button">Чёрные</button>
          <button class="radio-chip ${state.newGameColor === "random" ? "selected" : ""}" data-color="random" type="button">Случайно</button>
        </div>
        <input id="input-fen" class="text-input mono" type="text" placeholder="FEN (необязательно)" value="${esc(state.newGameFen)}" />
        <div class="inline-confirm">
          <button class="btn btn-primary" id="btn-start-game" type="button" ${state.busy ? "disabled" : ""}>Начать</button>
          <button class="btn" id="btn-cancel-new" type="button">Отмена</button>
        </div>
      </div>`
    : "";

  const aiToggleHtml = state.canSendMessage
    ? `<label class="toggle-row">
        <span>Автоотправка хода ИИ</span>
        <input type="checkbox" id="chk-autosend" ${state.autoSendToAi ? "checked" : ""} />
      </label>`
    : "";

  const tauntBubble =
    lastTaunt
      ? `<div class="banter-bubble">
          <span class="banter-bubble-label">${esc(lastTaunt.senderName)}:</span>
          <span>${esc(lastTaunt.text)}</span>
        </div>`
      : "";

  const prevScrollMoves = root.querySelector("#moves-scroll")?.scrollTop;
  const prevScrollBanter = root.querySelector("#banter-feed")?.scrollTop;
  const activeId = document.activeElement?.id;

  root.innerHTML = `
    ${renderTopbar()}
    <div class="layout">
      <div class="board-column">
        ${renderPlayerBar(topColor, s)}
        ${topIsAi ? tauntBubble : ""}
        <div class="board-wrapper">
          <div class="board">${renderBoardHtml(s, false)}</div>
          ${promoOverlay}
        </div>
        ${renderPlayerBar(bottomColor, s)}
        ${!topIsAi ? tauntBubble : ""}
      </div>

      <div class="side-panel">
        <div class="card status-banner ${st.cls}">
          <div class="status-title">${st.title}</div>
          <div class="status-sub">${st.subtitle}</div>
          ${drawOfferActions}
          ${canNudgeAi ? `<button class="btn btn-primary" id="btn-nudge-ai" type="button" style="margin-top:6px;">Запросить ход ИИ</button>` : ""}
        </div>

        ${state.errorText ? `<div class="error-toast">${esc(state.errorText)}</div>` : ""}
        ${state.infoText ? `<div class="info-toast">${esc(state.infoText)}</div>` : ""}

        <div class="card">
          <div class="controls-grid">
            <button class="btn btn-primary" id="btn-new-toggle" type="button">Новая партия</button>
            <button class="btn" id="btn-flip" type="button">Повернуть</button>
            <button class="btn" id="btn-undo" type="button" ${(s.history.length === 0 && s.status === "active") || state.busy ? "disabled" : ""}>Назад</button>
            <button class="btn" id="btn-draw" type="button" ${s.status !== "active" || state.busy || s.drawOfferBy === "human" ? "disabled" : ""}>${s.drawOfferBy === "ai" ? "Принять ничью" : "Ничья"}</button>
            ${resignControl}
          </div>
          ${newGameForm}
          <div style="margin-top:8px; border-top:1px solid var(--border); padding-top:6px;">
            ${aiToggleHtml}
            <label class="toggle-row">
              <span>Свободный режим (за оба цвета)</span>
              <input type="checkbox" id="chk-freeplay" ${state.freePlay ? "checked" : ""} />
            </label>
          </div>
        </div>

        <div class="card">
          <div class="section-header">
            <span class="section-title">Чат и подколы (${s.banter.length})</span>
            ${isWebMode ? `<a href="/watch" class="nav-link" style="padding:2px 6px;font-size:11px;">Эфир →</a>` : ""}
          </div>
          <div class="banter-feed" id="banter-feed">
            ${renderBanterMessages(s.banter)}
          </div>
          <form class="banter-form" id="player-banter-form">
            <input id="input-player-banter" class="text-input" type="text" placeholder="Ответить ИИ…" value="${esc(state.banterInput)}" maxlength="300" />
            <button class="btn btn-primary btn-sm" type="submit">→</button>
          </form>
        </div>

        <div class="card">
          <div class="section-header">
            <span class="section-title">Ходы (${s.history.length})</span>
            <span class="section-title">#${s.gameId}</span>
          </div>
          <div class="moves-scroll" id="moves-scroll">
            ${renderMovesTable(s)}
          </div>
          <div class="utility-row" style="margin-top:8px;">
            <button class="btn" id="btn-copy-pgn" type="button">Копировать PGN</button>
            <button class="btn" id="btn-copy-fen" type="button">Копировать FEN</button>
          </div>
        </div>
      </div>
    </div>
  `;

  bindBoardAndCommon(s, false);

  root.querySelector("#btn-undo")?.addEventListener("click", () => void handleUndo());
  root.querySelector("#btn-draw")?.addEventListener("click", () => void handleOfferDraw());
  root.querySelector("#btn-accept-draw")?.addEventListener("click", () => void handleOfferDraw());
  root.querySelector("#btn-decline-draw")?.addEventListener("click", () => void handleDeclineDraw());
  root.querySelector("#btn-nudge-ai")?.addEventListener("click", () => void handleNudgeAi());

  root.querySelector("#btn-resign")?.addEventListener("click", () => {
    state.confirmResign = true;
    renderCurrentView();
  });
  root.querySelector("#btn-resign-yes")?.addEventListener("click", () => void handleResign("human"));
  root.querySelector("#btn-resign-no")?.addEventListener("click", () => {
    state.confirmResign = false;
    renderCurrentView();
  });

  root.querySelector("#btn-new-toggle")?.addEventListener("click", () => {
    state.showNewGameForm = !state.showNewGameForm;
    renderCurrentView();
  });
  root.querySelector("#btn-cancel-new")?.addEventListener("click", () => {
    state.showNewGameForm = false;
    renderCurrentView();
  });
  root.querySelector("#btn-start-game")?.addEventListener("click", () => void handleNewGame());

  root.querySelectorAll<HTMLElement>(".radio-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const c = chip.dataset.color as HumanColorSetting | undefined;
      if (c) {
        state.newGameColor = c;
        renderCurrentView();
      }
    });
  });

  const fenInput = root.querySelector<HTMLInputElement>("#input-fen");
  fenInput?.addEventListener("input", () => {
    state.newGameFen = fenInput.value;
  });

  const banterInput = root.querySelector<HTMLInputElement>("#input-player-banter");
  banterInput?.addEventListener("input", () => {
    state.banterInput = banterInput.value;
  });
  root.querySelector("#player-banter-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void handleSendPlayerComment(state.banterInput);
  });

  root.querySelector("#chk-autosend")?.addEventListener("change", (e) => {
    state.autoSendToAi = (e.target as HTMLInputElement).checked;
  });
  root.querySelector("#chk-freeplay")?.addEventListener("change", (e) => {
    state.freePlay = (e.target as HTMLInputElement).checked;
    state.selectedSquare = null;
    renderCurrentView();
  });

  if (prevScrollMoves !== undefined) {
    const el = root.querySelector("#moves-scroll");
    if (el) el.scrollTop = prevScrollMoves;
  }
  if (prevScrollBanter !== undefined) {
    const el = root.querySelector("#banter-feed");
    if (el) el.scrollTop = prevScrollBanter;
  }
  syncAutoScroll(s);

  if (activeId === "input-player-banter" && banterInput) {
    banterInput.focus();
    banterInput.setSelectionRange(banterInput.value.length, banterInput.value.length);
  } else if (activeId === "input-fen" && fenInput) {
    fenInput.focus();
  }
}

function renderWatchView() {
  const s = state.snapshot;
  if (!s) {
    root.innerHTML = `${renderTopbar()}<div class="loading-state">Подключение к трансляции…</div>`;
    return;
  }

  const topColor: Color = state.flipped ? "w" : "b";
  const bottomColor: Color = state.flipped ? "b" : "w";
  const st = statusRu(s);
  const adv = s.captured.materialAdvantage;
  const matText = adv === 0 ? "Материал поровну" : adv > 0 ? `Белые +${adv}` : `Чёрные +${Math.abs(adv)}`;

  const prevScrollMoves = root.querySelector("#moves-scroll")?.scrollTop;
  const prevScrollBanter = root.querySelector("#banter-feed")?.scrollTop;

  root.innerHTML = `
    ${renderTopbar()}
    <div class="layout watch-layout">
      <div class="board-column">
        ${renderPlayerBar(topColor, s)}
        <div class="board-wrapper">
          <div class="board">${renderBoardHtml(s, true)}</div>
        </div>
        ${renderPlayerBar(bottomColor, s)}
      </div>

      <div class="side-panel">
        <div class="card status-banner ${st.cls}">
          <div class="section-header" style="margin-bottom:2px;">
            <span class="section-title">👁 Режим наблюдателя</span>
            <span class="section-title">#${s.gameId}</span>
          </div>
          <div class="status-title">${st.title}</div>
          <div class="status-sub">${st.subtitle}</div>
          <div style="margin-top:6px;">
            <div class="field-label"><span>Баланс материала</span><span>${matText}</span></div>
            <div class="material-bar-wrap" style="margin-top:4px;">
              <div class="material-bar-white" style="width:${materialBarPercent(adv)}%;"></div>
            </div>
          </div>
        </div>

        ${state.infoText ? `<div class="info-toast">${esc(state.infoText)}</div>` : ""}

        <div class="card">
          <div class="section-header">
            <span class="section-title">Комментарии и подколы ИИ (${s.banter.length})</span>
          </div>
          <div class="banter-feed tall" id="banter-feed">
            ${renderBanterMessages(s.banter)}
          </div>
        </div>

        <div class="card">
          <div class="section-header">
            <span class="section-title">История ходов (${s.history.length})</span>
            <button class="btn btn-sm" id="btn-flip" type="button">Повернуть</button>
          </div>
          <div class="moves-scroll tall" id="moves-scroll">
            ${renderMovesTable(s)}
          </div>
          <div class="utility-row" style="margin-top:8px;">
            <button class="btn" id="btn-copy-pgn" type="button">Копировать PGN</button>
            <button class="btn" id="btn-copy-fen" type="button">Копировать FEN</button>
          </div>
        </div>
      </div>
    </div>
  `;

  bindBoardAndCommon(s, true);
  if (prevScrollMoves !== undefined) {
    const el = root.querySelector("#moves-scroll");
    if (el) el.scrollTop = prevScrollMoves;
  }
  if (prevScrollBanter !== undefined) {
    const el = root.querySelector("#banter-feed");
    if (el) el.scrollTop = prevScrollBanter;
  }
  syncAutoScroll(s);
}

/**
 * Admin Room uses persistent form DOM so polling updates live board/banter/status
 * WITHOUT losing focus or erasing typed API keys/prompts!
 */
function renderAdminAuthGate() {
  const configured = state.adminAuth?.passwordConfigured ?? true;
  root.innerHTML = `
    ${renderTopbar()}
    <div class="auth-wrap">
      <form class="auth-card" id="admin-auth-form">
        <div class="auth-icon">${configured ? "🔐" : "🛡"}</div>
        <div class="auth-title">${configured ? "Вход в админку" : "Создайте пароль админа"}</div>
        <div class="auth-sub">${
          configured
            ? "Введите пароль администратора, чтобы управлять ИИ, подколами и партией."
            : "Первый запуск: задайте пароль (минимум 4 символа), чтобы защитить панель администратора."
        }</div>
        ${state.authError ? `<div class="error-toast">${esc(state.authError)}</div>` : ""}
        <div class="field-group">
          <label class="field-label" for="auth-password">Пароль</label>
          <input id="auth-password" class="text-input" type="password" autocomplete="${configured ? "current-password" : "new-password"}" placeholder="Минимум 4 символа" required />
        </div>
        ${
          configured
            ? ""
            : `<div class="field-group">
                <label class="field-label" for="auth-password-confirm">Повторите пароль</label>
                <input id="auth-password-confirm" class="text-input" type="password" autocomplete="new-password" placeholder="Повторите пароль" required />
              </div>`
        }
        <button class="btn btn-primary" type="submit" ${state.authBusy ? "disabled" : ""}>
          ${state.authBusy ? "Проверка…" : configured ? "Войти" : "Сохранить и войти"}
        </button>
        <div class="auth-links">
          <a href="/" class="nav-link">← К игре</a>
          <a href="/watch" class="nav-link">👁 Наблюдатель</a>
        </div>
      </form>
    </div>
  `;

  root.querySelector("#admin-auth-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwd = root.querySelector<HTMLInputElement>("#auth-password")?.value ?? "";
    const confirmEl = root.querySelector<HTMLInputElement>("#auth-password-confirm");
    if (!configured && confirmEl && pwd !== confirmEl.value) {
      state.authError = "Пароли не совпадают.";
      renderAdminAuthGate();
      return;
    }
    state.authBusy = true;
    state.authError = null;
    try {
      const endpoint = configured ? "/api/admin/login" : "/api/admin/setup";
      await apiJson<{ ok: boolean; auth: AdminAuthStatus }>(endpoint, "POST", { password: pwd });
      state.adminAuth = { passwordConfigured: true, authenticated: true };
      state.adminDraft = null;
      adminMounted = false;
      await pollState();
    } catch (err) {
      state.authError = err instanceof Error ? err.message : String(err);
    } finally {
      state.authBusy = false;
      renderCurrentView();
    }
  });
}

async function handleAdminLogout() {
  try {
    await apiJson("/api/admin/logout", "POST", {});
  } catch {
    // ignore
  }
  state.adminAuth = {
    passwordConfigured: state.adminAuth?.passwordConfigured ?? true,
    authenticated: false,
  };
  state.adminDraft = null;
  state.authError = null;
  adminMounted = false;
  renderCurrentView();
}

function updateAdminMobileTabs() {
  root.querySelectorAll<HTMLElement>("#admin-mobile-tabs .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.adminTab);
  });
  root.querySelectorAll<HTMLElement>(".mobile-section[data-section]").forEach((sec) => {
    sec.classList.toggle("mobile-active", sec.dataset.section === state.adminTab);
  });
}

function mountAdminShell() {
  adminMounted = true;
  root.innerHTML = `
    <div id="admin-topbar"></div>
    <div class="mobile-tabs" id="admin-mobile-tabs">
      <button class="tab-btn admin-tab" data-tab="board" type="button">Доска</button>
      <button class="tab-btn admin-tab" data-tab="ai" type="button">ИИ</button>
      <button class="tab-btn admin-tab" data-tab="chat" type="button">Чат</button>
      <button class="tab-btn admin-tab" data-tab="game" type="button">Партия</button>
      <button class="tab-btn admin-tab" data-tab="security" type="button">Пароль</button>
    </div>
    <div class="layout admin-layout has-mobile-tab">
      <div class="board-column mobile-section" data-section="board">
        <div id="admin-top-bar"></div>
        <div class="board-wrapper">
          <div class="board" id="admin-board"></div>
        </div>
        <div id="admin-bottom-bar"></div>
        <div class="card" id="admin-live-status"></div>
      </div>

      <div class="side-panel">
        <div id="admin-toast"></div>

        <div class="card mobile-section" data-section="ai" id="admin-ai-card">
          <div class="section-header">
            <span class="section-title">🤖 Подключение ИИ-соперника</span>
            <span class="section-title" id="admin-runner-badge"></span>
          </div>
          <div class="form-stack">
            <div class="field-group">
              <span class="field-label">Провайдер</span>
              <div class="radio-row" id="admin-provider-chips">
                <button class="radio-chip" data-provider="mcp" type="button">MCP Агент</button>
                <button class="radio-chip" data-provider="local" type="button">Локальный бот</button>
                <button class="radio-chip" data-provider="openai_compatible" type="button">OpenAI / Ollama</button>
                <button class="radio-chip" data-provider="anthropic" type="button">Claude API</button>
              </div>
            </div>

            <div class="field-group">
              <label class="field-label" for="adm-name">Имя ИИ на доске</label>
              <input id="adm-name" class="text-input" type="text" placeholder="Например: Гроссмейстер Ollama" />
            </div>

            <div id="adm-local-fields" class="field-group hidden">
              <span class="field-label">Сложность локального движка</span>
              <div class="radio-row" id="adm-diff-chips">
                <button class="radio-chip" data-diff="easy" type="button">Лёгкий</button>
                <button class="radio-chip" data-diff="medium" type="button">Средний</button>
                <button class="radio-chip" data-diff="hard" type="button">Сложный</button>
              </div>
            </div>

            <div id="adm-openai-fields" class="form-stack hidden">
              <div class="preset-row">
                <button class="btn btn-sm" type="button" data-preset="openai">OpenAI</button>
                <button class="btn btn-sm" type="button" data-preset="ollama">Ollama (local)</button>
                <button class="btn btn-sm" type="button" data-preset="lmstudio">LM Studio</button>
                <button class="btn btn-sm" type="button" data-preset="openrouter">OpenRouter</button>
              </div>
              <div class="field-row">
                <div class="field-group">
                  <label class="field-label" for="adm-oai-url">Base URL</label>
                  <input id="adm-oai-url" class="text-input mono" type="text" placeholder="https://api.openai.com/v1" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="adm-oai-model">Модель</label>
                  <input id="adm-oai-model" class="text-input mono" type="text" placeholder="gpt-4o-mini" />
                </div>
              </div>
              <div class="field-group">
                <label class="field-label" for="adm-oai-key">
                  <span>API-ключ (для Ollama можно пусто)</span>
                  <span id="adm-oai-key-status"></span>
                </label>
                <div class="inline-confirm">
                  <input id="adm-oai-key" class="text-input mono" type="password" placeholder="Вставьте новый ключ…" />
                  <button class="btn btn-sm btn-danger" id="adm-oai-clear" type="button">Сброс</button>
                </div>
              </div>
            </div>

            <div id="adm-anthropic-fields" class="form-stack hidden">
              <div class="field-row">
                <div class="field-group">
                  <label class="field-label" for="adm-ant-url">Base URL</label>
                  <input id="adm-ant-url" class="text-input mono" type="text" placeholder="https://api.anthropic.com" />
                </div>
                <div class="field-group">
                  <label class="field-label" for="adm-ant-model">Модель</label>
                  <input id="adm-ant-model" class="text-input mono" type="text" placeholder="claude-3-5-sonnet-latest" />
                </div>
              </div>
              <div class="field-group">
                <label class="field-label" for="adm-ant-key">
                  <span>Anthropic API-ключ</span>
                  <span id="adm-ant-key-status"></span>
                </label>
                <div class="inline-confirm">
                  <input id="adm-ant-key" class="text-input mono" type="password" placeholder="sk-ant-…" />
                  <button class="btn btn-sm btn-danger" id="adm-ant-clear" type="button">Сброс</button>
                </div>
              </div>
            </div>

            <div id="adm-llm-extra" class="form-stack hidden">
              <div class="field-group">
                <label class="field-label" for="adm-prompt">Системный промпт / характер ИИ</label>
                <textarea id="adm-prompt" class="text-area"></textarea>
              </div>
              <div class="field-group">
                <label class="field-label" for="adm-temp"><span>Температура</span><span id="adm-temp-val">0.5</span></label>
                <input id="adm-temp" type="range" min="0" max="1.5" step="0.1" />
              </div>
            </div>

            <div class="divider"></div>

            <div class="field-group">
              <span class="field-label">🔥 Уровень подколов ИИ</span>
              <div class="radio-row" id="adm-banter-chips">
                <button class="radio-chip" data-blevel="off" type="button">Выкл</button>
                <button class="radio-chip" data-blevel="friendly" type="button">Дружеский</button>
                <button class="radio-chip" data-blevel="sarcastic" type="button">Сарказм</button>
                <button class="radio-chip" data-blevel="roast" type="button">Прожарка</button>
              </div>
            </div>

            <div>
              <label class="toggle-row">
                <span>Автоответ ИИ после хода игрока</span>
                <input type="checkbox" id="adm-autoreply" />
              </label>
              <label class="toggle-row">
                <span>Подколы включены</span>
                <input type="checkbox" id="adm-banter-on" />
              </label>
              <label class="toggle-row">
                <span>Реагировать подколами на ходы игрока</span>
                <input type="checkbox" id="adm-banter-human" />
              </label>
            </div>

            <div class="controls-grid">
              <button class="btn btn-primary" id="adm-save" type="button">Сохранить настройки</button>
              <button class="btn" id="adm-test" type="button">Проверить подключение</button>
              <button class="btn btn-primary" id="adm-force-move" type="button">Ход ИИ сейчас</button>
              <button class="btn" id="adm-gen-banter" type="button">Подколоть сейчас</button>
            </div>
            <div id="adm-test-result"></div>
          </div>
        </div>

        <div class="card mobile-section" data-section="chat">
          <div class="section-header">
            <span class="section-title">💬 Комментарии и ручные подколы</span>
            <button class="btn btn-sm" id="adm-clear-banter" type="button">Очистить</button>
          </div>
          <div class="banter-feed" id="banter-feed"></div>
          <form class="banter-form" id="adm-banter-form">
            <select id="adm-banter-author" class="select-input" style="width:110px;flex-shrink:0;">
              <option value="ai">От ИИ</option>
              <option value="admin">От Админа</option>
            </select>
            <input id="adm-banter-text" class="text-input" type="text" placeholder="Написать подкол или комментарий…" maxlength="300" />
            <button class="btn btn-primary btn-sm" type="submit">Отправить</button>
          </form>
        </div>

        <div class="card mobile-section" data-section="game">
          <div class="section-header">
            <span class="section-title">🎮 Управление партией</span>
            <span class="section-title" id="adm-game-id"></span>
          </div>
          <div class="controls-grid cols-3">
            <button class="btn btn-primary" id="adm-new-w" type="button">Новая (Игрок W)</button>
            <button class="btn btn-primary" id="adm-new-b" type="button">Новая (Игрок B)</button>
            <button class="btn" id="btn-flip" type="button">Повернуть</button>
            <button class="btn" id="adm-undo" type="button">Назад (1)</button>
            <button class="btn" id="adm-draw" type="button">Ничья</button>
            <button class="btn btn-danger" id="adm-resign-h" type="button">Сдать игрока</button>
            <button class="btn btn-danger btn-full" id="adm-resign-ai" type="button">Сдать ИИ</button>
          </div>
          <div class="field-group" style="margin-top:8px;">
            <div class="inline-confirm">
              <input id="adm-fen" class="text-input mono" type="text" placeholder="Свой FEN для новой партии (необязательно)" />
              <button class="btn btn-sm" id="adm-new-fen" type="button">С FEN</button>
            </div>
          </div>
          <div class="moves-scroll" id="moves-scroll" style="margin-top:8px;"></div>
          <div class="utility-row" style="margin-top:8px;">
            <button class="btn" id="btn-copy-pgn" type="button">Копировать PGN</button>
            <button class="btn" id="btn-copy-fen" type="button">Копировать FEN</button>
          </div>
        </div>

        <div class="card mobile-section" data-section="security">
          <div class="section-header">
            <span class="section-title">🔐 Безопасность и пароль</span>
            <button class="btn btn-sm btn-danger" id="adm-logout-card" type="button">Выйти</button>
          </div>
          <form class="form-stack" id="adm-password-form">
            <div class="field-row">
              <div class="field-group">
                <label class="field-label" for="adm-pwd-current">Текущий пароль</label>
                <input id="adm-pwd-current" class="text-input" type="password" autocomplete="current-password" required />
              </div>
              <div class="field-group">
                <label class="field-label" for="adm-pwd-new">Новый пароль</label>
                <input id="adm-pwd-new" class="text-input" type="password" autocomplete="new-password" placeholder="Мин. 4 символа" required />
              </div>
            </div>
            <button class="btn btn-primary" type="submit">Сменить пароль</button>
          </form>
        </div>
      </div>
    </div>
  `;

  root.querySelectorAll<HTMLElement>("#admin-mobile-tabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as AdminTab | undefined;
      if (tab) {
        state.adminTab = tab;
        updateAdminMobileTabs();
      }
    });
  });

  root.querySelector("#adm-logout-card")?.addEventListener("click", () => void handleAdminLogout());
  root.querySelector("#adm-password-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const curEl = root.querySelector<HTMLInputElement>("#adm-pwd-current");
    const newEl = root.querySelector<HTMLInputElement>("#adm-pwd-new");
    try {
      const res = await apiJson<{ ok: boolean; message: string }>("/api/admin/password", "POST", {
        currentPassword: curEl?.value ?? "",
        newPassword: newEl?.value ?? "",
      });
      if (curEl) curEl.value = "";
      if (newEl) newEl.value = "";
      showInfo(res.message || "Пароль изменён.");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  updateAdminMobileTabs();

  // Bind Admin Form events ONCE
  const d = () => state.adminDraft!;

  root.querySelectorAll<HTMLElement>("#admin-provider-chips .radio-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      if (!state.adminDraft) return;
      const p = chip.dataset.provider as AiProviderType;
      state.adminDraft.provider = p;
      if (p === "local") state.adminDraft.aiDisplayName = "Локальный бот";
      else if (p === "mcp") state.adminDraft.aiDisplayName = "MCP ИИ";
      else if (p === "openai_compatible") state.adminDraft.aiDisplayName = state.adminDraft.openaiModel || "OpenAI ИИ";
      else if (p === "anthropic") state.adminDraft.aiDisplayName = state.adminDraft.anthropicModel || "Claude ИИ";
      const nameEl = root.querySelector<HTMLInputElement>("#adm-name");
      if (nameEl) nameEl.value = state.adminDraft.aiDisplayName;
      updateAdminFormVisibility();
    });
  });

  root.querySelectorAll<HTMLElement>("#adm-diff-chips .radio-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      if (!state.adminDraft) return;
      state.adminDraft.localDifficulty = chip.dataset.diff as LocalDifficulty;
      updateAdminFormVisibility();
    });
  });

  root.querySelectorAll<HTMLElement>("#adm-banter-chips .radio-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      if (!state.adminDraft) return;
      const lvl = chip.dataset.blevel as BanterLevel;
      state.adminDraft.banterLevel = lvl;
      state.adminDraft.banterEnabled = lvl !== "off";
      const onChk = root.querySelector<HTMLInputElement>("#adm-banter-on");
      if (onChk) onChk.checked = state.adminDraft.banterEnabled;
      updateAdminFormVisibility();
    });
  });

  root.querySelectorAll<HTMLElement>("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!state.adminDraft) return;
      const preset = btn.dataset.preset;
      if (preset === "openai") {
        d().openaiBaseUrl = "https://api.openai.com/v1";
        d().openaiModel = "gpt-4o-mini";
        d().aiDisplayName = "GPT-4o mini";
      } else if (preset === "ollama") {
        d().openaiBaseUrl = "http://127.0.0.1:11434/v1";
        d().openaiModel = "qwen2.5:7b";
        d().aiDisplayName = "Ollama";
      } else if (preset === "lmstudio") {
        d().openaiBaseUrl = "http://127.0.0.1:1234/v1";
        d().openaiModel = "local-model";
        d().aiDisplayName = "LM Studio";
      } else if (preset === "openrouter") {
        d().openaiBaseUrl = "https://openrouter.ai/api/v1";
        d().openaiModel = "openai/gpt-4o-mini";
        d().aiDisplayName = "OpenRouter";
      }
      populateAdminInputs();
    });
  });

  const bindText = (sel: string, apply: (v: string) => void) => {
    root.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel)?.addEventListener("input", (e) => {
      if (!state.adminDraft) return;
      apply((e.target as HTMLInputElement).value);
    });
  };
  bindText("#adm-name", (v) => { d().aiDisplayName = v; });
  bindText("#adm-oai-url", (v) => { d().openaiBaseUrl = v; });
  bindText("#adm-oai-model", (v) => { d().openaiModel = v; });
  bindText("#adm-oai-key", (v) => { d().openaiApiKey = v; });
  bindText("#adm-ant-url", (v) => { d().anthropicBaseUrl = v; });
  bindText("#adm-ant-model", (v) => { d().anthropicModel = v; });
  bindText("#adm-ant-key", (v) => { d().anthropicApiKey = v; });
  bindText("#adm-prompt", (v) => { d().systemPrompt = v; });

  root.querySelector<HTMLInputElement>("#adm-temp")?.addEventListener("input", (e) => {
    if (!state.adminDraft) return;
    const val = Number.parseFloat((e.target as HTMLInputElement).value);
    d().temperature = Number.isFinite(val) ? val : 0.5;
    const lbl = root.querySelector("#adm-temp-val");
    if (lbl) lbl.textContent = d().temperature.toFixed(1);
  });

  root.querySelector<HTMLInputElement>("#adm-autoreply")?.addEventListener("change", (e) => {
    if (state.adminDraft) d().autoReply = (e.target as HTMLInputElement).checked;
  });
  root.querySelector<HTMLInputElement>("#adm-banter-on")?.addEventListener("change", (e) => {
    if (state.adminDraft) d().banterEnabled = (e.target as HTMLInputElement).checked;
  });
  root.querySelector<HTMLInputElement>("#adm-banter-human")?.addEventListener("change", (e) => {
    if (state.adminDraft) d().banterOnHumanMoves = (e.target as HTMLInputElement).checked;
  });

  root.querySelector("#adm-oai-clear")?.addEventListener("click", async () => {
    try {
      const res = await apiJson<{ config: PublicAdminConfig; runner: AiRunnerStatus }>("/api/admin/config", "POST", { clearOpenaiKey: true });
      state.runner = res.runner;
      syncAdminDraftFromConfig(res.config);
      populateAdminInputs();
      showInfo("OpenAI API-ключ очищен.");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-ant-clear")?.addEventListener("click", async () => {
    try {
      const res = await apiJson<{ config: PublicAdminConfig; runner: AiRunnerStatus }>("/api/admin/config", "POST", { clearAnthropicKey: true });
      state.runner = res.runner;
      syncAdminDraftFromConfig(res.config);
      populateAdminInputs();
      showInfo("Anthropic API-ключ очищен.");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-save")?.addEventListener("click", async () => {
    if (!state.adminDraft) return;
    try {
      const res = await apiJson<{ config: PublicAdminConfig; runner: AiRunnerStatus }>(
        "/api/admin/config",
        "POST",
        state.adminDraft,
      );
      state.runner = res.runner;
      syncAdminDraftFromConfig(res.config);
      populateAdminInputs();
      showInfo("Настройки ИИ и подколов сохранены!");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-test")?.addEventListener("click", async () => {
    if (!state.adminDraft) return;
    state.testResult = { ok: true, text: "Проверка подключения…" };
    updateAdminDynamicSections();
    try {
      const res = await apiJson<{ ok: boolean; latencyMs: number; detail: string }>(
        "/api/admin/test-ai",
        "POST",
        state.adminDraft,
      );
      state.testResult = { ok: res.ok, text: `${res.detail} (${res.latencyMs} мс)` };
    } catch (err) {
      state.testResult = { ok: false, text: `Ошибка: ${err instanceof Error ? err.message : String(err)}` };
    }
    updateAdminDynamicSections();
  });

  root.querySelector("#adm-force-move")?.addEventListener("click", async () => {
    try {
      showInfo("ИИ выбирает ход…");
      const res = await apiJson<{ snapshot: GameStateSnapshot; runner: AiRunnerStatus }>(
        "/api/admin/ai-move",
        "POST",
        {},
      );
      applySnapshot(res.snapshot, res.runner);
      showInfo(`Ход выполнен: ${res.snapshot.lastMove?.san ?? ""}`);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-gen-banter")?.addEventListener("click", async () => {
    try {
      const res = await apiJson<{ snapshot: GameStateSnapshot }>("/api/admin/banter", "POST", { generate: true });
      applySnapshot(res.snapshot);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-clear-banter")?.addEventListener("click", async () => {
    try {
      const res = await apiJson<{ snapshot: GameStateSnapshot }>("/api/admin/clear-banter", "POST", {});
      applySnapshot(res.snapshot);
      showInfo("Чат подколов очищен.");
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  root.querySelector("#adm-banter-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = root.querySelector<HTMLInputElement>("#adm-banter-text");
    const authorSel = root.querySelector<HTMLSelectElement>("#adm-banter-author");
    const text = input?.value.trim() ?? "";
    if (!text) return;
    try {
      const res = await apiJson<{ snapshot: GameStateSnapshot }>("/api/admin/banter", "POST", {
        author: authorSel?.value === "admin" ? "admin" : "ai",
        text,
      });
      if (input) input.value = "";
      applySnapshot(res.snapshot);
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  });

  const startNew = async (color: HumanColorSetting, useFen = false) => {
    const fenVal = useFen ? root.querySelector<HTMLInputElement>("#adm-fen")?.value.trim() : "";
    try {
      const data = await callAppTool("app_new_game", {
        humanColor: color,
        ...(fenVal ? { fen: fenVal } : {}),
      });
      if (isGameStateSnapshot(data)) {
        applySnapshot(data);
        showInfo("Новая партия начата.");
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : String(err));
    }
  };
  root.querySelector("#adm-new-w")?.addEventListener("click", () => void startNew("white"));
  root.querySelector("#adm-new-b")?.addEventListener("click", () => void startNew("black"));
  root.querySelector("#adm-new-fen")?.addEventListener("click", () => void startNew("white", true));
  root.querySelector("#adm-undo")?.addEventListener("click", () => void handleUndo());
  root.querySelector("#adm-draw")?.addEventListener("click", () => void handleOfferDraw());
  root.querySelector("#adm-resign-h")?.addEventListener("click", () => void handleResign("human"));
  root.querySelector("#adm-resign-ai")?.addEventListener("click", () => void handleResign("ai"));

  root.querySelector("#btn-flip")?.addEventListener("click", () => {
    state.flipped = !state.flipped;
    state.flippedManually = true;
    updateAdminDynamicSections();
  });
  root.querySelector("#btn-copy-pgn")?.addEventListener("click", () => {
    if (state.snapshot) void copyText("PGN", state.snapshot.pgn);
  });
  root.querySelector("#btn-copy-fen")?.addEventListener("click", () => {
    if (state.snapshot) void copyText("FEN", state.snapshot.fen);
  });
}

function updateAdminFormVisibility() {
  const d = state.adminDraft;
  if (!d) return;

  root.querySelectorAll<HTMLElement>("#admin-provider-chips .radio-chip").forEach((c) => {
    c.classList.toggle("selected", c.dataset.provider === d.provider);
  });
  root.querySelectorAll<HTMLElement>("#adm-diff-chips .radio-chip").forEach((c) => {
    c.classList.toggle("selected", c.dataset.diff === d.localDifficulty);
  });
  root.querySelectorAll<HTMLElement>("#adm-banter-chips .radio-chip").forEach((c) => {
    c.classList.toggle("selected", c.dataset.blevel === d.banterLevel);
  });

  root.querySelector("#adm-local-fields")?.classList.toggle("hidden", d.provider !== "local");
  root.querySelector("#adm-openai-fields")?.classList.toggle("hidden", d.provider !== "openai_compatible");
  root.querySelector("#adm-anthropic-fields")?.classList.toggle("hidden", d.provider !== "anthropic");
  root.querySelector("#adm-llm-extra")?.classList.toggle("hidden", d.provider !== "openai_compatible" && d.provider !== "anthropic");
}

function populateAdminInputs() {
  const d = state.adminDraft;
  const c = state.adminConfig;
  if (!d || !c) return;

  const setVal = (sel: string, val: string) => {
    const el = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(sel);
    if (el) el.value = val;
  };
  setVal("#adm-name", d.aiDisplayName);
  setVal("#adm-oai-url", d.openaiBaseUrl);
  setVal("#adm-oai-model", d.openaiModel);
  setVal("#adm-oai-key", d.openaiApiKey);
  setVal("#adm-ant-url", d.anthropicBaseUrl);
  setVal("#adm-ant-model", d.anthropicModel);
  setVal("#adm-ant-key", d.anthropicApiKey);
  setVal("#adm-prompt", d.systemPrompt);
  setVal("#adm-temp", String(d.temperature));

  const tempLbl = root.querySelector("#adm-temp-val");
  if (tempLbl) tempLbl.textContent = d.temperature.toFixed(1);

  const oaiStatus = root.querySelector("#adm-oai-key-status");
  if (oaiStatus) oaiStatus.textContent = c.hasOpenaiKey ? `сохранён: ${c.openaiApiKeyMasked}` : "не задан";
  const antStatus = root.querySelector("#adm-ant-key-status");
  if (antStatus) antStatus.textContent = c.hasAnthropicKey ? `сохранён: ${c.anthropicApiKeyMasked}` : "не задан";

  const setChk = (sel: string, checked: boolean) => {
    const el = root.querySelector<HTMLInputElement>(sel);
    if (el) el.checked = checked;
  };
  setChk("#adm-autoreply", d.autoReply);
  setChk("#adm-banter-on", d.banterEnabled);
  setChk("#adm-banter-human", d.banterOnHumanMoves);

  updateAdminFormVisibility();
}

function updateAdminDynamicSections() {
  const s = state.snapshot;
  const topbarHost = root.querySelector("#admin-topbar");
  if (topbarHost) {
    topbarHost.innerHTML = renderTopbar();
    topbarHost.querySelector("#adm-logout-btn")?.addEventListener("click", () => void handleAdminLogout());
  }

  const toastHost = root.querySelector("#admin-toast");
  if (toastHost) {
    toastHost.innerHTML = state.errorText
      ? `<div class="error-toast">${esc(state.errorText)}</div>`
      : state.infoText
        ? `<div class="info-toast">${esc(state.infoText)}</div>`
        : "";
  }

  const testHost = root.querySelector("#adm-test-result");
  if (testHost) {
    testHost.innerHTML = state.testResult
      ? `<div class="${state.testResult.ok ? "info-toast" : "error-toast"}">${esc(state.testResult.text)}</div>`
      : "";
  }

  const runnerBadge = root.querySelector("#admin-runner-badge");
  if (runnerBadge && state.runner) {
    runnerBadge.textContent = state.runner.thinking
      ? "ДУМАЕТ…"
      : state.runner.lastLatencyMs !== null
        ? `${state.runner.lastLatencyMs} мс`
        : providerShortLabel(state.runner.provider);
  }

  if (!s) return;

  const topColor: Color = state.flipped ? "w" : "b";
  const bottomColor: Color = state.flipped ? "b" : "w";
  const topBar = root.querySelector("#admin-top-bar");
  const bottomBar = root.querySelector("#admin-bottom-bar");
  const board = root.querySelector("#admin-board");
  if (topBar) topBar.innerHTML = renderPlayerBar(topColor, s);
  if (bottomBar) bottomBar.innerHTML = renderPlayerBar(bottomColor, s);
  if (board) board.innerHTML = renderBoardHtml(s, true);

  const st = statusRu(s);
  const liveStatus = root.querySelector("#admin-live-status");
  if (liveStatus) {
    const errLine = state.runner?.lastError
      ? `<div class="error-toast" style="margin-top:6px;">Ошибка ИИ: ${esc(state.runner.lastError)}</div>`
      : "";
    liveStatus.innerHTML = `
      <div class="status-title">${st.title}</div>
      <div class="status-sub">${st.subtitle}</div>
      <div class="runner-meta" style="margin-top:6px;">
        <span>Режим: <b>${esc(providerShortLabel(state.runner?.provider))}</b></span>
        <span>Ходов: <b>${s.history.length}</b></span>
        <span>Материал: <b>${s.captured.materialAdvantage >= 0 ? `+${s.captured.materialAdvantage}` : s.captured.materialAdvantage}</b></span>
      </div>
      ${errLine}
    `;
  }

  const gameId = root.querySelector("#adm-game-id");
  if (gameId) gameId.textContent = `#${s.gameId}`;

  const movesScroll = root.querySelector("#moves-scroll");
  if (movesScroll) {
    const prev = movesScroll.scrollTop;
    movesScroll.innerHTML = renderMovesTable(s);
    movesScroll.scrollTop = prev;
  }

  const banterFeed = root.querySelector("#banter-feed");
  if (banterFeed) {
    const prev = banterFeed.scrollTop;
    banterFeed.innerHTML = renderBanterMessages(s.banter);
    banterFeed.scrollTop = prev;
  }

  syncAutoScroll(s);
}

function renderCurrentView() {
  if (viewMode === "watch") {
    renderWatchView();
  } else if (viewMode === "admin") {
    if (!state.adminAuth) {
      root.innerHTML = `${renderTopbar()}<div class="loading-state">Проверка доступа…</div>`;
      return;
    }
    if (!state.adminAuth.authenticated) {
      adminMounted = false;
      renderAdminAuthGate();
      return;
    }
    if (!adminMounted) {
      mountAdminShell();
      populateAdminInputs();
    }
    updateAdminDynamicSections();
  } else {
    renderPlayerView();
  }
}

async function pollState() {
  if (!state.canCallServer || pollInFlight || state.busy) return;
  pollInFlight = true;
  try {
    if (viewMode === "admin" && isWebMode) {
      if (!state.adminAuth?.authenticated) {
        const auth = await apiJson<AdminAuthStatus>("/api/admin/auth", "GET");
        const changed =
          !state.adminAuth ||
          state.adminAuth.passwordConfigured !== auth.passwordConfigured ||
          state.adminAuth.authenticated !== auth.authenticated;
        state.adminAuth = auth;
        if (!auth.authenticated) {
          if (changed) renderCurrentView();
          return;
        }
      }
      const res = await apiJson<{
        snapshot: GameStateSnapshot;
        config: PublicAdminConfig;
        runner: AiRunnerStatus;
        auth?: AdminAuthStatus;
      }>("/api/admin/state", "GET");
      if (res.auth) state.adminAuth = res.auth;
      const prevRunnerJson = JSON.stringify(state.runner);
      state.runner = res.runner;
      if (!state.adminDraft) {
        syncAdminDraftFromConfig(res.config);
        renderCurrentView();
        populateAdminInputs();
      } else {
        state.adminConfig = res.config;
      }
      if (
        !state.snapshot ||
        state.snapshot.gameId !== res.snapshot.gameId ||
        state.snapshot.version !== res.snapshot.version ||
        JSON.stringify(res.runner) !== prevRunnerJson
      ) {
        applySnapshot(res.snapshot, res.runner);
      } else {
        updateAdminDynamicSections();
      }
      return;
    }

    const data = await callAppTool("app_get_state", {
      knownGameId: state.snapshot?.gameId,
      knownVersion: state.snapshot?.version,
    });
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
    } else if (viewMode !== "admin" && isWebMode) {
      // Refresh topbar AI thinking status even when board unchanged.
      const topbar = root.querySelector("#topbar");
      if (topbar) topbar.outerHTML = renderTopbar();
    }
  } catch {
    // Ignore transient polling errors.
  } finally {
    pollInFlight = false;
  }
}

function startPolling() {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    void pollState();
  }, 1500);
}

app.ontoolinput = () => {
  if (!state.snapshot) {
    root.innerHTML = `<div class="loading-state">Подготовка шахматной доски…</div>`;
  }
};

app.ontoolresult = (result) => {
  if (isGameStateSnapshot(result.structuredContent)) {
    applySnapshot(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  if (isWebMode) {
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    applyDocumentTheme(prefersDark ? "dark" : "light");
    window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
      applyDocumentTheme(e.matches ? "dark" : "light");
    });
    state.canSendMessage = false;
    state.canCallServer = true;
    await pollState();
    startPolling();
    return;
  }

  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.canSendMessage = Boolean(caps?.message);
  state.canCallServer = caps?.serverTools !== undefined ? Boolean(caps.serverTools) : true;

  if (!state.snapshot && state.canCallServer) {
    await pollState();
  }
  startPolling();
}

init().catch((err) => {
  root.innerHTML = `<div class="error-toast" style="margin:16px;">Ошибка инициализации MCP App: ${
    err instanceof Error ? err.message : String(err)
  }</div>`;
});
