import { Chess, type Square, type PieceSymbol } from "chess.js";
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  BanterAuthor,
  BanterEntry,
  BoardSquarePiece,
  CapturedPieces,
  Color,
  GameStateSnapshot,
  GameStatus,
  HumanColorSetting,
  LegalMoveSummary,
  MoveRecord,
  PersistedGameFile,
  PieceType,
} from "../shared/types.js";

const DEFAULT_START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const PIECE_VALUES: Record<PieceType, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

const STARTING_COUNTS: Record<PieceType, number> = {
  p: 8,
  n: 2,
  b: 2,
  r: 2,
  q: 1,
  k: 1,
};

function isValidPieceType(v: string): v is PieceType {
  return v === "p" || v === "n" || v === "b" || v === "r" || v === "q" || v === "k";
}

function normalizeColor(c: "w" | "b"): Color {
  return c;
}

function colorNameRu(c: Color): string {
  return c === "w" ? "белые" : "чёрные";
}

function colorNameEn(c: Color): string {
  return c === "w" ? "White" : "Black";
}

export class GameStore {
  private readonly filePath: string;
  private data: PersistedGameFile;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = resolve(dataDir, "current-game.json");
    this.data = this.loadOrCreate();
  }

  private createFreshGame(options?: {
    humanColor?: HumanColorSetting;
    fen?: string;
    title?: string;
  }): PersistedGameFile {
    const startFen = options?.fen?.trim() || DEFAULT_START_FEN;
    // Validate starting FEN (throws informative error if invalid).
    const testChess = new Chess();
    testChess.load(startFen);

    let humanColor: Color = "w";
    const req = options?.humanColor ?? "white";
    if (req === "black") humanColor = "b";
    else if (req === "random") humanColor = Math.random() < 0.5 ? "w" : "b";

    const now = new Date().toISOString();
    return {
      gameId: randomUUID().slice(0, 8),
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

  private loadOrCreate(): PersistedGameFile {
    if (existsSync(this.filePath)) {
      try {
        const raw = readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as PersistedGameFile;
        if (parsed && typeof parsed.initialFen === "string" && Array.isArray(parsed.moves)) {
          // Verify replay succeeds cleanly
          this.rebuildChess(parsed);
          return parsed;
        }
      } catch {
        // Fall through and start a fresh game if file is corrupted.
      }
    }
    const fresh = this.createFreshGame();
    this.persist(fresh);
    return fresh;
  }

  private reloadFromDisk(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedGameFile;
      if (parsed && typeof parsed.initialFen === "string" && Array.isArray(parsed.moves)) {
        if (parsed.version !== this.data.version || parsed.gameId !== this.data.gameId) {
          this.data = parsed;
        }
      }
    } catch {
      // Ignore transient read issues.
    }
  }

  private persist(next: PersistedGameFile): void {
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
    this.data = next;
  }

  private rebuildChess(state: PersistedGameFile): Chess {
    const chess = new Chess();
    chess.load(state.initialFen);
    for (const m of state.moves) {
      const res = chess.move(m.san);
      if (!res) {
        throw new Error(`Stored game corruption: illegal move "${m.san}" at FEN ${chess.fen()}`);
      }
    }
    return chess;
  }

  private computeCaptured(chess: Chess): CapturedPieces {
    const remaining: Record<Color, Record<PieceType, number>> = {
      w: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
      b: { p: 0, n: 0, b: 0, r: 0, q: 0, k: 0 },
    };
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell) {
          remaining[cell.color][cell.type] += 1;
        }
      }
    }

    const order: PieceType[] = ["q", "r", "b", "n", "p"];
    const wCaptured: PieceType[] = [];
    const bCaptured: PieceType[] = [];

    // Pieces missing from starting count — note promotions can make remaining exceed starting count.
    for (const p of order) {
      const missingW = Math.max(0, STARTING_COUNTS[p] - remaining.w[p]);
      const missingB = Math.max(0, STARTING_COUNTS[p] - remaining.b[p]);
      for (let i = 0; i < missingW; i++) wCaptured.push(p);
      for (let i = 0; i < missingB; i++) bCaptured.push(p);
    }

    let matW = 0;
    let matB = 0;
    for (const p of order) {
      matW += remaining.w[p] * PIECE_VALUES[p];
      matB += remaining.b[p] * PIECE_VALUES[p];
    }

    return {
      w: wCaptured,
      b: bCaptured,
      materialAdvantage: matW - matB,
    };
  }

  private findCheckedKingSquare(chess: Chess): string | null {
    if (!chess.inCheck()) return null;
    const turn = chess.turn();
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell && cell.type === "k" && cell.color === turn) {
          return cell.square;
        }
      }
    }
    return null;
  }

  private computeStatus(state: PersistedGameFile, chess: Chess): {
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
      return {
        status: "draw_agreement",
        winner: null,
        statusText: "Draw by agreement.",
      };
    }

    if (chess.isCheckmate()) {
      const winner: Color = chess.turn() === "w" ? "b" : "w";
      const who = winner === humanColor ? "Human" : "AI";
      return {
        status: "checkmate",
        winner,
        statusText: `Checkmate! ${colorNameEn(winner)} (${who}) wins!`,
      };
    }

    if (chess.isStalemate()) {
      return {
        status: "stalemate",
        winner: null,
        statusText: "Draw by stalemate.",
      };
    }

    if (chess.isThreefoldRepetition()) {
      return {
        status: "draw_threefold",
        winner: null,
        statusText: "Draw by threefold repetition.",
      };
    }

    if (chess.isInsufficientMaterial()) {
      return {
        status: "draw_insufficient",
        winner: null,
        statusText: "Draw by insufficient material.",
      };
    }

    if (typeof chess.isDrawByFiftyMoves === "function" && chess.isDrawByFiftyMoves()) {
      return {
        status: "draw_fifty_moves",
        winner: null,
        statusText: "Draw by fifty-move rule.",
      };
    }

    if (chess.isDraw()) {
      return {
        status: "draw_fifty_moves",
        winner: null,
        statusText: "Draw.",
      };
    }

    const turn = chess.turn();
    const who = turn === humanColor ? "Human" : "AI";
    const checkNote = chess.inCheck() ? " — CHECK!" : "";
    return {
      status: "active",
      winner: null,
      statusText: `${colorNameEn(turn)} to move (${who})${checkNote}`,
    };
  }

  public getSnapshot(): GameStateSnapshot {
    this.reloadFromDisk();
    const chess = this.rebuildChess(this.data);
    const { status, winner, statusText } = this.computeStatus(this.data, chess);
    const aiColor: Color = this.data.humanColor === "w" ? "b" : "w";

    // Build full move records with moveNumber based on initial FEN fullmove number
    const initialFullMove = Number.parseInt(this.data.initialFen.split(" ")[5] ?? "1", 10) || 1;
    const initialTurn: Color = this.data.initialFen.split(" ")[1] === "b" ? "b" : "w";

    const history: MoveRecord[] = this.data.moves.map((m, idx) => {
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
      row.map((cell) =>
        cell
          ? {
              square: cell.square,
              type: cell.type,
              color: normalizeColor(cell.color),
            }
          : null,
      ),
    );

    const pgnHeader = [
      `[Event "${this.data.title.replace(/"/g, "'")}"]`,
      `[Date "${this.data.createdAt.slice(0, 10).replace(/-/g, ".")}"]`,
      `[White "${this.data.humanColor === "w" ? "Human" : "AI"}"]`,
      `[Black "${this.data.humanColor === "b" ? "Human" : "AI"}"]`,
      `[Result "${
        status === "active"
          ? "*"
          : winner === "w"
            ? "1-0"
            : winner === "b"
              ? "0-1"
              : "1/2-1/2"
      }"]`,
      this.data.initialFen !== DEFAULT_START_FEN ? `[SetUp "1"]\n[FEN "${this.data.initialFen}"]` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const moveText = chess.pgn({ maxWidth: 80, newline: "\n" });
    const fullPgn = moveText ? `${pgnHeader}\n\n${moveText}` : pgnHeader;

    return {
      gameId: this.data.gameId,
      title: this.data.title,
      version: this.data.version,
      createdAt: this.data.createdAt,
      updatedAt: this.data.updatedAt,
      initialFen: this.data.initialFen,
      fen: chess.fen(),
      pgn: fullPgn,
      turn: chess.turn(),
      humanColor: this.data.humanColor,
      aiColor,
      status,
      winner,
      statusText,
      inCheck: chess.inCheck(),
      checkedKingSquare: this.findCheckedKingSquare(chess),
      lastMove: last
        ? { from: last.from, to: last.to, san: last.san, uci: last.uci, playedBy: last.playedBy }
        : null,
      history,
      captured: this.computeCaptured(chess),
      legalMoves,
      drawOfferBy: this.data.drawOfferBy,
      banter: Array.isArray(this.data.banter) ? this.data.banter.slice(-120) : [],
      board,
      ascii: chess.ascii(),
    };
  }

  public newGame(options?: {
    humanColor?: HumanColorSetting;
    fen?: string;
    title?: string;
  }): GameStateSnapshot {
    const fresh = this.createFreshGame(options);
    this.persist(fresh);
    return this.getSnapshot();
  }

  public makeMove(params: {
    move?: string;
    from?: string;
    to?: string;
    promotion?: PieceType;
    actor: "human" | "ai";
    enforceTurn?: boolean;
  }): { snapshot: GameStateSnapshot; playedSan: string; playedUci: string } {
    this.reloadFromDisk();
    const chess = this.rebuildChess(this.data);
    const { status } = this.computeStatus(this.data, chess);
    if (status !== "active") {
      throw new Error(`Game is already over (${status}). Start a new game to play again.`);
    }

    const expectedActor: "human" | "ai" = chess.turn() === this.data.humanColor ? "human" : "ai";
    const enforce = params.enforceTurn ?? true;
    if (enforce && params.actor !== expectedActor) {
      const turnSide = colorNameRu(chess.turn());
      throw new Error(
        `It is not ${params.actor}'s turn. Current turn: ${colorNameEn(chess.turn())} (${turnSide}, ${expectedActor}).`,
      );
    }

    let result;
    const rawMove = params.move?.trim();
    if (rawMove) {
      // Support UCI format like "e2e4" or "e7e8q" as well as SAN like "Nf3" or "O-O"
      const uciMatch = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/i.exec(rawMove);
      if (uciMatch) {
        result = chess.move({
          from: uciMatch[1].toLowerCase() as Square,
          to: uciMatch[2].toLowerCase() as Square,
          promotion: uciMatch[3]?.toLowerCase() as PieceSymbol | undefined,
        });
      } else {
        // Normalize Russian zero castling or letter O castling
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

    if (!result) {
      throw new Error(`Illegal move: "${rawMove ?? `${params.from}${params.to}`}".`);
    }

    const uci = `${result.from}${result.to}${result.promotion ?? ""}`;
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      drawOfferBy: null, // Making a move implicitly declines a pending draw offer
      moves: [
        ...this.data.moves,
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

    this.persist(next);
    return {
      snapshot: this.getSnapshot(),
      playedSan: result.san,
      playedUci: uci,
    };
  }

  public undoMoves(plies = 1): GameStateSnapshot {
    this.reloadFromDisk();
    if (this.data.resignedBy || this.data.drawAgreed) {
      // Allow undoing resignation / draw agreement cleanly first
      const next: PersistedGameFile = {
        ...this.data,
        version: this.data.version + 1,
        updatedAt: new Date().toISOString(),
        resignedBy: null,
        drawAgreed: false,
        drawOfferBy: null,
      };
      this.persist(next);
      return this.getSnapshot();
    }

    if (this.data.moves.length === 0) {
      throw new Error("No moves to undo.");
    }

    const count = Math.max(1, Math.min(plies, this.data.moves.length));
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      drawOfferBy: null,
      moves: this.data.moves.slice(0, this.data.moves.length - count),
    };
    this.persist(next);
    return this.getSnapshot();
  }

  public resign(actor: "human" | "ai"): GameStateSnapshot {
    this.reloadFromDisk();
    const chess = this.rebuildChess(this.data);
    const { status } = this.computeStatus(this.data, chess);
    if (status !== "active") {
      throw new Error(`Game is already over (${status}).`);
    }
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      resignedBy: actor,
      drawOfferBy: null,
    };
    this.persist(next);
    return this.getSnapshot();
  }

  public offerOrAcceptDraw(actor: "human" | "ai"): GameStateSnapshot {
    this.reloadFromDisk();
    const chess = this.rebuildChess(this.data);
    const { status } = this.computeStatus(this.data, chess);
    if (status !== "active") {
      throw new Error(`Game is already over (${status}).`);
    }

    const other: "human" | "ai" = actor === "human" ? "ai" : "human";
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      drawAgreed: this.data.drawOfferBy === other,
      drawOfferBy: this.data.drawOfferBy === other ? null : actor,
    };
    this.persist(next);
    return this.getSnapshot();
  }

  public declineDraw(): GameStateSnapshot {
    this.reloadFromDisk();
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      drawOfferBy: null,
    };
    this.persist(next);
    return this.getSnapshot();
  }

  public addBanter(params: {
    author: BanterAuthor;
    senderName?: string;
    text: string;
    movePly?: number;
    tag?: string;
  }): { snapshot: GameStateSnapshot; entry: BanterEntry } {
    this.reloadFromDisk();
    const cleanText = params.text.trim().slice(0, 400);
    if (!cleanText) {
      throw new Error("Banter text cannot be empty.");
    }
    const defaultName: Record<BanterAuthor, string> = {
      ai: "ИИ",
      admin: "Админ",
      human: "Игрок",
      system: "Система",
    };
    const entry: BanterEntry = {
      id: randomUUID().slice(0, 8),
      author: params.author,
      senderName: params.senderName?.trim() || defaultName[params.author],
      text: cleanText,
      movePly: params.movePly ?? this.data.moves.length,
      tag: params.tag,
      timestamp: new Date().toISOString(),
    };
    const existing = Array.isArray(this.data.banter) ? this.data.banter : [];
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      banter: [...existing.slice(-119), entry],
    };
    this.persist(next);
    return { snapshot: this.getSnapshot(), entry };
  }

  public clearBanter(): GameStateSnapshot {
    this.reloadFromDisk();
    const next: PersistedGameFile = {
      ...this.data,
      version: this.data.version + 1,
      updatedAt: new Date().toISOString(),
      banter: [],
    };
    this.persist(next);
    return this.getSnapshot();
  }
}

export function formatSnapshotForModel(snapshot: GameStateSnapshot): string {
  const lines: string[] = [
    `Game: ${snapshot.title} (#${snapshot.gameId}) | Human: ${colorNameEn(snapshot.humanColor)} | AI: ${colorNameEn(snapshot.aiColor)}`,
    `Status: ${snapshot.statusText}`,
    `FEN: ${snapshot.fen}`,
  ];

  if (snapshot.lastMove) {
    lines.push(
      `Last move: ${snapshot.lastMove.san} (${snapshot.lastMove.uci}) by ${snapshot.lastMove.playedBy}`,
    );
  }

  if (snapshot.drawOfferBy) {
    lines.push(`Pending draw offer from: ${snapshot.drawOfferBy}`);
  }

  if (snapshot.captured.materialAdvantage !== 0) {
    const leader = snapshot.captured.materialAdvantage > 0 ? "White" : "Black";
    lines.push(`Material: ${leader} +${Math.abs(snapshot.captured.materialAdvantage)}`);
  }

  lines.push("", snapshot.ascii);

  if (snapshot.history.length > 0) {
    const pairs: string[] = [];
    for (let i = 0; i < snapshot.history.length; i++) {
      const m = snapshot.history[i];
      if (m.color === "w") {
        pairs.push(`${m.moveNumber}. ${m.san}`);
      } else if (pairs.length === 0) {
        pairs.push(`${m.moveNumber}... ${m.san}`);
      } else {
        pairs[pairs.length - 1] += ` ${m.san}`;
      }
    }
    lines.push("", `Moves: ${pairs.join(" ")}`);
  }

  if (snapshot.banter.length > 0) {
    lines.push("", "Recent chat / banter:");
    for (const b of snapshot.banter.slice(-5)) {
      lines.push(`  [${b.senderName}]: ${b.text}`);
    }
  }

  if (snapshot.status === "active") {
    const sideToMove = snapshot.turn === snapshot.humanColor ? "human" : "ai";
    lines.push(
      "",
      `Turn owner: ${sideToMove} (${colorNameEn(snapshot.turn)})`,
      `Legal moves (${snapshot.legalMoves.length}): ${snapshot.legalMoves.map((m) => m.san).join(", ")}`,
    );
  }

  return lines.join("\n");
}
