export type Color = "w" | "b";
export type PieceType = "p" | "n" | "b" | "r" | "q" | "k";
export type HumanColorSetting = "white" | "black" | "random";

export type GameStatus =
  | "active"
  | "checkmate"
  | "stalemate"
  | "draw_threefold"
  | "draw_insufficient"
  | "draw_fifty_moves"
  | "draw_agreement"
  | "resigned";

export interface BoardSquarePiece {
  square: string;
  type: PieceType;
  color: Color;
}

export interface MoveRecord {
  ply: number;
  moveNumber: number;
  color: Color;
  san: string;
  uci: string;
  from: string;
  to: string;
  piece: PieceType;
  captured?: PieceType;
  promotion?: PieceType;
  fen: string;
  playedBy: "human" | "ai";
  timestamp: string;
}

export interface CapturedPieces {
  /** White pieces captured (by Black) */
  w: PieceType[];
  /** Black pieces captured (by White) */
  b: PieceType[];
  /** Positive means White is ahead in material; negative means Black is ahead */
  materialAdvantage: number;
}

export interface LegalMoveSummary {
  from: string;
  to: string;
  san: string;
  uci: string;
  promotion?: PieceType;
  capture: boolean;
}

export interface GameStateSnapshot {
  gameId: string;
  title: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  initialFen: string;
  fen: string;
  pgn: string;
  turn: Color;
  humanColor: Color;
  aiColor: Color;
  status: GameStatus;
  winner: Color | null;
  statusText: string;
  inCheck: boolean;
  checkedKingSquare: string | null;
  lastMove: { from: string; to: string; san: string; uci: string; playedBy: "human" | "ai" } | null;
  history: MoveRecord[];
  captured: CapturedPieces;
  legalMoves: LegalMoveSummary[];
  drawOfferBy: "human" | "ai" | null;
  board: Array<Array<BoardSquarePiece | null>>;
  ascii: string;
}

export interface PersistedGameFile {
  gameId: string;
  title: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  initialFen: string;
  humanColor: Color;
  resignedBy: "human" | "ai" | null;
  drawAgreed: boolean;
  drawOfferBy: "human" | "ai" | null;
  moves: Array<{
    san: string;
    uci: string;
    from: string;
    to: string;
    piece: PieceType;
    captured?: PieceType;
    promotion?: PieceType;
    fen: string;
    playedBy: "human" | "ai";
    timestamp: string;
  }>;
}
