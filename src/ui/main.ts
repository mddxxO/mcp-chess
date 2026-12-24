import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import type {
  Color,
  GameStateSnapshot,
  HumanColorSetting,
  LegalMoveSummary,
  PieceType,
} from "../shared/types.js";
import { getPieceSvg, PIECE_UNICODE } from "./pieces.js";

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"];
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"];

interface PendingPromotion {
  from: string;
  to: string;
  color: Color;
}

interface UiState {
  snapshot: GameStateSnapshot | null;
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
  canSendMessage: boolean;
  canCallServer: boolean;
}

const state: UiState = {
  snapshot: null,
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
  canSendMessage: false,
  canCallServer: true,
};

declare global {
  interface Window {
    __CHESS_WEB_MODE__?: boolean;
  }
}

const isWebMode = Boolean(window.__CHESS_WEB_MODE__);
const app = new App({ name: "MCP Chess", version: "1.0.0" }, {});
const root = document.getElementById("app") as HTMLElement;

let pollTimer: number | null = null;
let pollInFlight = false;
let toastTimer: number | null = null;
let lastScrolledPly = -1;
let activeDrag: {
  from: string;
  pointerId: number;
  startX: number;
  startY: number;
  started: boolean;
  ghost: HTMLElement | null;
  hoverSquare: string | null;
} | null = null;

function showInfo(msg: string) {
  state.infoText = msg;
  state.errorText = null;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  render();
  toastTimer = window.setTimeout(() => {
    state.infoText = null;
    render();
  }, 3200);
}

function showError(msg: string) {
  state.errorText = msg;
  state.infoText = null;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  render();
  toastTimer = window.setTimeout(() => {
    state.errorText = null;
    render();
  }, 5000);
}

function applySnapshot(snap: GameStateSnapshot) {
  const isNewGame = !state.snapshot || state.snapshot.gameId !== snap.gameId;
  state.snapshot = snap;
  if (isNewGame && !state.flippedManually) {
    state.flipped = snap.humanColor === "b";
  }
  if (isNewGame) {
    state.selectedSquare = null;
    state.pendingPromo = null;
    state.confirmResign = false;
  } else if (state.selectedSquare) {
    // Clear selection if selected piece moved or game ended
    const stillLegal = getLegalMovesFrom(state.selectedSquare).length > 0;
    if (!stillLegal) state.selectedSquare = null;
  }
  render();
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

function canMoveSide(color: Color): boolean {
  const s = state.snapshot;
  if (!s || s.status !== "active") return false;
  if (state.freePlay) return s.turn === color;
  return s.turn === s.humanColor && color === s.humanColor;
}

function getLegalMovesFrom(square: string): LegalMoveSummary[] {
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

async function callAppTool(name: string, args: Record<string, unknown>) {
  if (isWebMode) {
    const res = await fetch(`/api/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const payload = (await res.json()) as {
      isError?: boolean;
      error?: string;
      structuredContent?: unknown;
    };
    if (!res.ok || payload.isError) {
      throw new Error(payload.error ?? "Ошибка выполнения действия.");
    }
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
      ? `Я сходил: ${moveLabel}. Твой ход! Сделай ход через MCP инструмент make_move.`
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

  // Check if promotion picker is needed
  if (!promotion) {
    const matches = s.legalMoves.filter((m) => m.from === from && m.to === to);
    if (matches.length === 0) return;
    if (matches.some((m) => m.promotion)) {
      const piece = getSquarePiece(from);
      if (piece) {
        state.pendingPromo = { from, to, color: piece.color };
        state.selectedSquare = null;
        render();
        return;
      }
    }
  }

  state.busy = true;
  state.pendingPromo = null;
  state.selectedSquare = null;
  state.confirmResign = false;
  render();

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
    render();
  }
}

async function handleNewGame() {
  if (state.busy) return;
  state.busy = true;
  state.errorText = null;
  render();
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
    render();
  }
}

async function handleUndo() {
  if (state.busy || !state.snapshot) return;
  state.busy = true;
  render();
  try {
    // Undo 2 plies if it's currently human's turn and >=2 moves played (rollback full pair),
    // otherwise undo 1 ply.
    const s = state.snapshot;
    const plies =
      !state.freePlay && s.status === "active" && s.turn === s.humanColor && s.history.length >= 2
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
    render();
  }
}

async function handleResign() {
  if (state.busy) return;
  state.busy = true;
  state.confirmResign = false;
  render();
  try {
    const data = await callAppTool("app_resign", {});
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
    }
  } catch (err) {
    showError(err instanceof Error ? err.message : String(err));
  } finally {
    state.busy = false;
    render();
  }
}

async function handleOfferDraw() {
  if (state.busy) return;
  state.busy = true;
  render();
  try {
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
    render();
  }
}

async function handleDeclineDraw() {
  if (state.busy) return;
  state.busy = true;
  render();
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
    render();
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
          text: `Твой ход в шахматной партии (${s.aiColor === "w" ? "белые" : "чёрные"}).${last} Вызови инструмент make_move.`,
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
    // Fallback for restricted clipboard in sandboxed iframes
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
  if (e.button !== 0 || state.busy || state.pendingPromo) return;
  const s = state.snapshot;
  if (!s) return;

  const piece = getSquarePiece(square);

  // If a square is already selected and clicking a legal target -> move immediately
  if (state.selectedSquare && state.selectedSquare !== square) {
    const legal = getLegalMovesFrom(state.selectedSquare);
    if (legal.some((m) => m.to === square)) {
      void executeMove(state.selectedSquare, square);
      return;
    }
  }

  // Otherwise, try selecting/dragging own movable piece
  if (piece && canMoveSide(piece.color)) {
    e.preventDefault();
    if (state.selectedSquare === square) {
      // Allow re-click to deselect unless user drags
      state.selectedSquare = null;
      render();
      return;
    }

    state.selectedSquare = square;
    render();

    const squareEl = root.querySelector(`.square[data-square="${square}"]`) as HTMLElement | null;
    if (squareEl) {
      activeDrag = {
        from: square,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        started: false,
        ghost: null,
        hoverSquare: null,
      };
    }
  } else {
    state.selectedSquare = null;
    render();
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

window.addEventListener("pointercancel", () => {
  cleanupDrag();
});

function statusRu(s: GameStateSnapshot): { title: string; subtitle: string; cls: string } {
  const humanWord = s.humanColor === "w" ? "белые" : "чёрные";
  const aiWord = s.aiColor === "w" ? "белые" : "чёрные";
  if (s.status === "checkmate") {
    const youWon = s.winner === s.humanColor;
    return {
      title: youWon ? "Мат! Вы победили" : "Мат! Победил ИИ",
      subtitle: `${s.winner === "w" ? "Белые" : "Чёрные"} поставили мат`,
      cls: "gameover",
    };
  }
  if (s.status === "stalemate") {
    return { title: "Ничья — пат", subtitle: "У стороны на ходу нет легальных ходов", cls: "gameover" };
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
      title: humanWon ? "Победа! ИИ сдался" : "Вы сдались",
      subtitle: `Партия #${s.gameId} окончена`,
      cls: "gameover",
    };
  }

  if (s.drawOfferBy === "ai") {
    return {
      title: "ИИ предлагает ничью",
      subtitle: "Примите или отклоните предложение ниже",
      cls: "draw-offer",
    };
  }

  const yourTurn = s.turn === s.humanColor;
  const title = yourTurn
    ? s.inCheck
      ? "Шах! Ваш ход"
      : "Ваш ход"
    : s.inCheck
      ? "Шах! Ход ИИ"
      : "Ход ИИ";
  const subtitle = state.freePlay
    ? `Свободный режим — ход ${s.turn === "w" ? "белых" : "чёрных"}`
    : yourTurn
      ? `Вы играете за ${humanWord}`
      : `Ожидаем ответ ИИ (${aiWord})`;
  return {
    title,
    subtitle,
    cls: s.inCheck ? "check" : "",
  };
}

function renderPlayerBar(side: Color, s: GameStateSnapshot): string {
  const isHuman = side === s.humanColor;
  const isTurn = s.status === "active" && s.turn === side;
  const label = isHuman ? "Вы" : "ИИ";
  const colorLabel = side === "w" ? "Белые" : "Чёрные";

  // Pieces captured BY this side are the opponent's missing pieces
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
        <span class="player-name">${label}</span>
        <span class="player-badge ${isTurn ? "turn" : ""}">${isTurn ? "Ход" : colorLabel}</span>
      </div>
      <div class="captured-strip">${capHtml}${advHtml}</div>
    </div>
  `;
}

function renderMovesTable(s: GameStateSnapshot): string {
  if (s.history.length === 0) {
    return `<div class="empty-moves">Ходов пока нет</div>`;
  }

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

function render() {
  const s = state.snapshot;
  if (!s) {
    root.innerHTML = `<div class="loading-state">Ожидание состояния партии…</div>`;
    return;
  }

  const topColor: Color = state.flipped ? "w" : "b";
  const bottomColor: Color = state.flipped ? "b" : "w";

  const legalTargets = new Map<string, boolean>();
  if (state.selectedSquare) {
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
      const isLastMove =
        s.lastMove && (s.lastMove.from === square || s.lastMove.to === square);
      const isSelected = state.selectedSquare === square;
      const isInCheck = s.checkedKingSquare === square;
      const cell = s.board[rankIdx]?.[fileIdx];

      const classes = ["square", isLight ? "light" : "dark"];
      if (isLastMove) classes.push("last-move");
      if (isSelected) classes.push("selected");
      if (isInCheck) classes.push("in-check");

      const coordRank =
        c === 0 ? `<span class="coord-rank">${RANKS[rankIdx]}</span>` : "";
      const coordFile =
        r === 7 ? `<span class="coord-file">${FILES[fileIdx]}</span>` : "";
      const pieceHtml = cell
        ? `<div class="piece">${getPieceSvg(cell.color, cell.type)}</div>`
        : "";

      let indicatorHtml = "";
      if (legalTargets.has(square)) {
        const isCapture = legalTargets.get(square) || Boolean(cell);
        indicatorHtml = isCapture
          ? `<div class="legal-ring"></div>`
          : `<div class="legal-dot"></div>`;
      }

      boardHtml += `<div class="${classes.join(" ")}" data-square="${square}">${coordRank}${coordFile}${pieceHtml}${indicatorHtml}</div>`;
    }
  }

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
        <input id="input-fen" class="text-input" type="text" placeholder="FEN (необязательно)" value="${state.newGameFen.replace(/"/g, "&quot;")}" />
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

  const scrollTopBefore = root.querySelector(".moves-scroll")?.scrollTop;

  root.innerHTML = `
    <div class="layout">
      <div class="board-column">
        ${renderPlayerBar(topColor, s)}
        <div class="board-wrapper">
          <div class="board">${boardHtml}</div>
          ${promoOverlay}
        </div>
        ${renderPlayerBar(bottomColor, s)}
      </div>

      <div class="side-panel">
        <div class="card status-banner ${st.cls}">
          <div class="status-title">${st.title}</div>
          <div class="status-sub">${st.subtitle}</div>
          ${drawOfferActions}
          ${
            canNudgeAi
              ? `<button class="btn btn-primary" id="btn-nudge-ai" type="button" style="margin-top:6px;">Запросить ход ИИ</button>`
              : ""
          }
        </div>

        ${state.errorText ? `<div class="error-toast">${state.errorText}</div>` : ""}
        ${state.infoText ? `<div class="info-toast">${state.infoText}</div>` : ""}

        <div class="card">
          <div class="controls-grid">
            <button class="btn btn-primary" id="btn-new-toggle" type="button">Новая партия</button>
            <button class="btn" id="btn-flip" type="button">Повернуть</button>
            <button class="btn" id="btn-undo" type="button" ${
              (s.history.length === 0 && s.status === "active") || state.busy ? "disabled" : ""
            }>Назад</button>
            <button class="btn" id="btn-draw" type="button" ${
              s.status !== "active" || state.busy || s.drawOfferBy === "human" ? "disabled" : ""
            }>${s.drawOfferBy === "ai" ? "Принять ничью" : "Ничья"}</button>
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

  // Bind board events
  root.querySelectorAll<HTMLElement>(".square").forEach((el) => {
    const sq = el.dataset.square;
    if (!sq) return;
    el.addEventListener("pointerdown", (e) => onSquarePointerDown(e, sq));
  });

  // Promotion buttons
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
      render();
    }
  });

  // Controls
  root.querySelector("#btn-flip")?.addEventListener("click", () => {
    state.flipped = !state.flipped;
    state.flippedManually = true;
    render();
  });

  root.querySelector("#btn-undo")?.addEventListener("click", () => void handleUndo());
  root.querySelector("#btn-draw")?.addEventListener("click", () => void handleOfferDraw());
  root.querySelector("#btn-accept-draw")?.addEventListener("click", () => void handleOfferDraw());
  root.querySelector("#btn-decline-draw")?.addEventListener("click", () => void handleDeclineDraw());
  root.querySelector("#btn-nudge-ai")?.addEventListener("click", () => void handleNudgeAi());

  root.querySelector("#btn-resign")?.addEventListener("click", () => {
    state.confirmResign = true;
    render();
  });
  root.querySelector("#btn-resign-yes")?.addEventListener("click", () => void handleResign());
  root.querySelector("#btn-resign-no")?.addEventListener("click", () => {
    state.confirmResign = false;
    render();
  });

  root.querySelector("#btn-new-toggle")?.addEventListener("click", () => {
    state.showNewGameForm = !state.showNewGameForm;
    render();
  });
  root.querySelector("#btn-cancel-new")?.addEventListener("click", () => {
    state.showNewGameForm = false;
    render();
  });
  root.querySelector("#btn-start-game")?.addEventListener("click", () => void handleNewGame());

  root.querySelectorAll<HTMLElement>(".radio-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const c = chip.dataset.color as HumanColorSetting | undefined;
      if (c) {
        state.newGameColor = c;
        render();
      }
    });
  });

  const fenInput = root.querySelector<HTMLInputElement>("#input-fen");
  fenInput?.addEventListener("input", () => {
    state.newGameFen = fenInput.value;
  });

  root.querySelector("#chk-autosend")?.addEventListener("change", (e) => {
    state.autoSendToAi = (e.target as HTMLInputElement).checked;
  });

  root.querySelector("#chk-freeplay")?.addEventListener("change", (e) => {
    state.freePlay = (e.target as HTMLInputElement).checked;
    state.selectedSquare = null;
    render();
  });

  root.querySelector("#btn-copy-pgn")?.addEventListener("click", () => {
    void copyText("PGN", s.pgn);
  });
  root.querySelector("#btn-copy-fen")?.addEventListener("click", () => {
    void copyText("FEN", s.fen);
  });

  // Keep scroll position stable across re-renders; only jump to bottom on a new move.
  const movesScroll = root.querySelector("#moves-scroll");
  if (movesScroll) {
    if (s.history.length !== lastScrolledPly) {
      movesScroll.scrollTop = movesScroll.scrollHeight;
      lastScrolledPly = s.history.length;
    } else if (scrollTopBefore !== undefined) {
      movesScroll.scrollTop = scrollTopBefore;
    }
  }
}

async function pollState() {
  if (!state.canCallServer || pollInFlight || state.busy) return;
  pollInFlight = true;
  try {
    const data = await callAppTool("app_get_state", {
      knownGameId: state.snapshot?.gameId,
      knownVersion: state.snapshot?.version,
    });
    if (isGameStateSnapshot(data)) {
      applySnapshot(data);
    }
  } catch {
    // Silently ignore transient polling errors (e.g. frame reloading).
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

// Register MCP Apps SDK handlers BEFORE connect() so no initial notification is missed.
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

  // Fetch initial state right away in case the view was reopened or result omitted.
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
