#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { z } from "zod";
import { GameStore, formatSnapshotForModel } from "./game-store.js";
import { AdminConfigStore } from "./admin-store.js";
import { buildAutoBanterForAiMove } from "./ai-engine.js";
import type { GameStateSnapshot, PieceType } from "../shared/types.js";

const APP_URI = "ui://chess/app.html";

const INLINE_UI_META = {
  ui: { resourceUri: APP_URI },
};

const PANE_UI_META = {
  ui: { resourceUri: APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Chess" },
      { type: "global", title: "Chess" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] as Array<"model" | "app"> },
};

function parseArgs(argv: string[]): { dataDir: string; appHtmlPath: string } {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  let dataDir = process.env.CHESS_DATA_DIR || resolve(homedir(), ".mcp-chess");
  let appHtmlPath = process.env.CHESS_APP_HTML || resolve(thisDir, "../ui/app.html");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--data_dir=")) {
      dataDir = arg.slice("--data_dir=".length);
    } else if (arg === "--data_dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--data-dir" && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg.startsWith("--app_html=")) {
      appHtmlPath = arg.slice("--app_html=".length);
    } else if (arg === "--app_html" && argv[i + 1]) {
      appHtmlPath = argv[++i];
    }
  }

  return { dataDir, appHtmlPath };
}

function toStructured(snapshot: GameStateSnapshot): Record<string, unknown> {
  return snapshot as unknown as Record<string, unknown>;
}

function buildToolResponse(snapshot: GameStateSnapshot, prefixText?: string) {
  const body = formatSnapshotForModel(snapshot);
  const text = prefixText ? `${prefixText}\n\n${body}` : body;
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: toStructured(snapshot),
  };
}

function buildErrorResponse(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

function buildTextOnlyResponse(text: string, snapshot?: GameStateSnapshot) {
  if (snapshot) {
    return {
      content: [{ type: "text" as const, text }],
      structuredContent: toStructured(snapshot),
    };
  }
  return {
    content: [{ type: "text" as const, text }],
  };
}

const promotionSchema = z.enum(["q", "r", "b", "n"]).optional();

async function main() {
  const { dataDir, appHtmlPath } = parseArgs(process.argv.slice(2));
  const store = new GameStore(dataDir);
  const adminStore = new AdminConfigStore(dataDir);

  const server = new McpServer(
    {
      name: "mcp-chess",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // Register interactive MCP App UI resource (single self-contained HTML file).
  registerAppResource(
    server,
    "Chess Board App",
    APP_URI,
    {
      description: "Interactive chessboard UI for playing chess against the AI over MCP.",
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const html = readFileSync(appHtmlPath, "utf8");
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // ── Model + UI tools ─────────────────────────────────────────────────────

  registerAppTool(
    server,
    "open_chess",
    {
      title: "Chess",
      description:
        "Open or refresh the interactive chess board showing the current game against the human.",
      inputSchema: {
        showHint: z.boolean().optional().describe("Optional unused UI hint parameter."),
      },
      _meta: PANE_UI_META,
    },
    async () => {
      try {
        const snapshot = store.getSnapshot();
        return buildToolResponse(snapshot, "Interactive chess board is ready.");
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "new_game",
    {
      title: "Start New Chess Game",
      description:
        "Start a new chess game against the human. Choose which color the human plays ('white', 'black', or 'random'). If the AI plays White, call make_move afterwards to play the opening move.",
      inputSchema: {
        humanColor: z
          .enum(["white", "black", "random"])
          .optional()
          .describe("Color for the human player (default: 'white')."),
        fen: z
          .string()
          .optional()
          .describe("Optional starting FEN position (defaults to standard chess starting position)."),
        title: z.string().optional().describe("Optional title for the game."),
      },
      _meta: PANE_UI_META,
    },
    async ({ humanColor, fen, title }) => {
      try {
        const snapshot = store.newGame({ humanColor, fen, title });
        const humanLabel = snapshot.humanColor === "w" ? "White" : "Black";
        const aiLabel = snapshot.aiColor === "w" ? "White" : "Black";
        const hint =
          snapshot.turn === snapshot.aiColor
            ? `New game started! Human plays ${humanLabel}, AI plays ${aiLabel}. It is the AI's turn to move.`
            : `New game started! Human plays ${humanLabel}, AI plays ${aiLabel}. Waiting for the human's first move.`;
        return buildToolResponse(snapshot, hint);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "make_move",
    {
      title: "Make Chess Move",
      description:
        "Play a chess move for the AI (accepts SAN like 'e4', 'Nf3', 'O-O', 'exd5' or UCI like 'e2e4', 'e7e8q', or explicit from/to squares). Also refreshes the interactive chess board.",
      inputSchema: {
        move: z
          .string()
          .optional()
          .describe("Move in SAN (e.g. 'Nf3', 'O-O', 'e4') or UCI (e.g. 'g1f3', 'e7e8q')."),
        from: z.string().optional().describe("Origin square (e.g. 'e2'), if not using 'move'."),
        to: z.string().optional().describe("Destination square (e.g. 'e4'), if not using 'move'."),
        promotion: promotionSchema.describe("Promotion piece if promoting: 'q', 'r', 'b', or 'n'."),
        comment: z
          .string()
          .optional()
          .describe("Optional short witty banter / taunt message to show on the board with the move."),
        onBehalfOfHuman: z
          .boolean()
          .optional()
          .describe("Set true only when the human explicitly asks you to enter their move via chat."),
      },
      _meta: INLINE_UI_META,
    },
    async ({ move, from, to, promotion, comment, onBehalfOfHuman }) => {
      try {
        const before = store.getSnapshot();
        const actor = onBehalfOfHuman ? "human" : "ai";
        const materialBeforeForAi =
          before.aiColor === "w"
            ? before.captured.materialAdvantage
            : -before.captured.materialAdvantage;

        let { snapshot, playedSan, playedUci } = store.makeMove({
          move,
          from,
          to,
          promotion: promotion as PieceType | undefined,
          actor,
          enforceTurn: true,
        });

        const adminCfg = adminStore.getInternalConfig();
        if (actor === "ai") {
          const customComment = comment?.trim();
          const lastMoveRecord = snapshot.history[snapshot.history.length - 1];
          const banterText =
            customComment ||
            buildAutoBanterForAiMove(
              snapshot,
              playedSan,
              lastMoveRecord?.captured,
              lastMoveRecord?.promotion,
              materialBeforeForAi,
              adminCfg,
            );
          if (banterText) {
            snapshot = store.addBanter({
              author: "ai",
              senderName: adminCfg.aiDisplayName || "MCP ИИ",
              text: banterText,
              movePly: snapshot.history.length,
              tag: customComment ? "mcp" : "auto",
            }).snapshot;
          }
        } else if (comment?.trim()) {
          snapshot = store.addBanter({
            author: "human",
            senderName: "Игрок",
            text: comment.trim(),
            movePly: snapshot.history.length,
          }).snapshot;
        }

        const label = actor === "ai" ? "AI" : "Human";
        return buildToolResponse(snapshot, `${label} played ${playedSan} (${playedUci}).`);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  server.registerTool(
    "send_banter",
    {
      title: "Send Chess Banter",
      description:
        "Post a short witty taunt, joke, or commentary message from the AI into the live chess chat / spectator room.",
      inputSchema: {
        text: z.string().min(1).max(300).describe("Short witty taunt or commentary in Russian or English."),
      },
    },
    async ({ text }) => {
      try {
        const adminCfg = adminStore.getInternalConfig();
        const { snapshot, entry } = store.addBanter({
          author: "ai",
          senderName: adminCfg.aiDisplayName || "MCP ИИ",
          text,
          tag: "mcp",
        });
        return buildToolResponse(snapshot, `Banter posted: "${entry.text}"`);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  // ── Model utility tools (text-first, no redundant UI frame) ──────────────

  server.registerTool(
    "get_board",
    {
      title: "Get Chess Board State",
      description:
        "Inspect the current chess position, FEN, ASCII board, whose turn it is, move history, and all legal moves.",
      inputSchema: {},
    },
    async () => {
      try {
        const snapshot = store.getSnapshot();
        return buildToolResponse(snapshot);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  server.registerTool(
    "get_pgn",
    {
      title: "Get Chess PGN",
      description: "Export the full PGN notation of the current chess game.",
      inputSchema: {},
    },
    async () => {
      try {
        const snapshot = store.getSnapshot();
        return buildTextOnlyResponse(snapshot.pgn, snapshot);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "undo_move",
    {
      title: "Undo Chess Move",
      description: "Undo the last move(s) in the current chess game (default 1 ply).",
      inputSchema: {
        plies: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Number of half-moves (plies) to undo (default: 1)."),
      },
      _meta: INLINE_UI_META,
    },
    async ({ plies }) => {
      try {
        const snapshot = store.undoMoves(plies ?? 1);
        return buildToolResponse(snapshot, `Undid ${plies ?? 1} half-move(s).`);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "resign",
    {
      title: "Resign Chess Game",
      description: "The AI resigns the current chess game.",
      inputSchema: {},
      _meta: INLINE_UI_META,
    },
    async () => {
      try {
        const snapshot = store.resign("ai");
        return buildToolResponse(snapshot, "AI resigned the game.");
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "offer_draw",
    {
      title: "Offer or Accept Draw",
      description:
        "The AI offers a draw to the human, or accepts a pending draw offer from the human.",
      inputSchema: {},
      _meta: INLINE_UI_META,
    },
    async () => {
      try {
        const snapshot = store.offerOrAcceptDraw("ai");
        const msg =
          snapshot.status === "draw_agreement"
            ? "AI accepted the draw offer. Game ended in a draw."
            : "AI offered a draw.";
        return buildToolResponse(snapshot, msg);
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "decline_draw",
    {
      title: "Decline Draw Offer",
      description: "Decline a pending draw offer from the human.",
      inputSchema: {},
      _meta: INLINE_UI_META,
    },
    async () => {
      try {
        const snapshot = store.declineDraw();
        return buildToolResponse(snapshot, "Draw offer declined.");
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  // ── App-only tools (UI <-> Server, hidden from model) ────────────────────

  registerAppTool(
    server,
    "app_get_state",
    {
      title: "App Get Chess State",
      description: "Fetch the latest chess game snapshot for the interactive UI.",
      inputSchema: {
        knownGameId: z.string().optional(),
        knownVersion: z.number().int().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ knownGameId, knownVersion }) => {
      try {
        const snapshot = store.getSnapshot();
        if (
          knownGameId &&
          knownVersion !== undefined &&
          snapshot.gameId === knownGameId &&
          snapshot.version === knownVersion
        ) {
          return {
            content: [{ type: "text" as const, text: "unchanged" }],
            structuredContent: {
              unchanged: true,
              gameId: snapshot.gameId,
              version: snapshot.version,
            },
          };
        }
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_make_move",
    {
      title: "App Make Human Move",
      description: "Submit a human move from the interactive chessboard UI.",
      inputSchema: {
        from: z.string(),
        to: z.string(),
        promotion: promotionSchema,
        freePlay: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ from, to, promotion, freePlay }) => {
      try {
        const { snapshot, playedSan, playedUci } = store.makeMove({
          from,
          to,
          promotion: promotion as PieceType | undefined,
          actor: "human",
          enforceTurn: !freePlay,
        });
        return {
          content: [{ type: "text" as const, text: `Played ${playedSan} (${playedUci}).` }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_new_game",
    {
      title: "App New Game",
      description: "Start a new chess game from the UI.",
      inputSchema: {
        humanColor: z.enum(["white", "black", "random"]).optional(),
        fen: z.string().optional(),
        title: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ humanColor, fen, title }) => {
      try {
        const snapshot = store.newGame({ humanColor, fen, title });
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_undo_move",
    {
      title: "App Undo Move",
      description: "Undo the last half-move(s) from the UI.",
      inputSchema: {
        plies: z.number().int().min(1).max(20).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ plies }) => {
      try {
        const snapshot = store.undoMoves(plies ?? 1);
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_resign",
    {
      title: "App Resign",
      description: "Human resigns from the UI.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const snapshot = store.resign("human");
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_offer_draw",
    {
      title: "App Offer/Accept Draw",
      description: "Human offers or accepts a draw from the UI.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const snapshot = store.offerOrAcceptDraw("human");
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_decline_draw",
    {
      title: "App Decline Draw",
      description: "Human declines AI's draw offer from the UI.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const snapshot = store.declineDraw();
        return {
          content: [{ type: "text" as const, text: snapshot.statusText }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  registerAppTool(
    server,
    "app_send_comment",
    {
      title: "App Send Comment",
      description: "Human sends a chat message from the interactive chessboard UI.",
      inputSchema: {
        text: z.string().min(1).max(300),
      },
      _meta: APP_ONLY_META,
    },
    async ({ text }) => {
      try {
        const { snapshot } = store.addBanter({
          author: "human",
          senderName: "Игрок",
          text,
        });
        return {
          content: [{ type: "text" as const, text: "Sent" }],
          structuredContent: toStructured(snapshot),
        };
      } catch (err) {
        return buildErrorResponse(err);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[mcp-chess] Ready (dataDir=${dataDir}, appHtml=${appHtmlPath})`);
}

main().catch((err) => {
  console.error("[mcp-chess] Fatal error:", err);
  process.exit(1);
});
