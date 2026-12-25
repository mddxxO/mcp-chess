export type Color = "w" | "b";
export type PieceType = "p" | "n" | "b" | "r" | "q" | "k";
export type HumanColorSetting = "white" | "black" | "random";

export type BanterLevel = "off" | "friendly" | "sarcastic" | "roast";
export type BanterAuthor = "ai" | "admin" | "human" | "system";

export type AiProviderType = "mcp" | "local" | "openai_compatible" | "anthropic";
export type LocalDifficulty = "easy" | "medium" | "hard";

export type ViewMode = "player" | "watch" | "admin";

export interface BanterEntry {
  id: string;
  author: BanterAuthor;
  senderName: string;
  text: string;
  movePly?: number;
  tag?: string;
  timestamp: string;
}

export interface AdminConfig {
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
}

export interface PublicAdminConfig {
  provider: AiProviderType;
  aiDisplayName: string;
  localDifficulty: LocalDifficulty;
  openaiBaseUrl: string;
  openaiModel: string;
  hasOpenaiKey: boolean;
  openaiApiKeyMasked: string;
  anthropicBaseUrl: string;
  anthropicModel: string;
  hasAnthropicKey: boolean;
  anthropicApiKeyMasked: string;
  systemPrompt: string;
  temperature: number;
  autoReply: boolean;
  banterEnabled: boolean;
  banterLevel: BanterLevel;
  banterOnHumanMoves: boolean;
  hasAdminPassword: boolean;
}

export interface AdminAuthStatus {
  passwordConfigured: boolean;
  authenticated: boolean;
}

export interface AiRunnerStatus {
  thinking: boolean;
  provider: AiProviderType;
  aiDisplayName: string;
  lastMoveAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
}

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
  aiName?: string;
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
  banter: BanterEntry[];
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
  banter?: BanterEntry[];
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
