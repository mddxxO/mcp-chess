#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { GameStore } from "./game-store.js";
import type { HumanColorSetting, PieceType } from "../shared/types.js";

function parseArgs(argv: string[]): { port: number; host: string; dataDir: string; appHtmlPath: string } {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  let port = Number.parseInt(process.env.PORT || process.env.CHESS_PORT || "3456", 10) || 3456;
  let host = process.env.HOST || "127.0.0.1";
  let dataDir =
    process.env.CHESS_DATA_DIR ||
    resolve(homedir(), ".gemini/antigravity/plugin_data/mcp-chess");
  let appHtmlPath = process.env.CHESS_APP_HTML || resolve(thisDir, "../ui/app.html");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--port=")) port = Number.parseInt(arg.slice(7), 10) || port;
    else if (arg === "--port" && argv[i + 1]) port = Number.parseInt(argv[++i], 10) || port;
    else if (arg.startsWith("--host=")) host = arg.slice(7);
    else if (arg === "--host" && argv[i + 1]) host = argv[++i];
    else if (arg.startsWith("--data_dir=")) dataDir = arg.slice("--data_dir=".length);
    else if (arg === "--data_dir" && argv[i + 1]) dataDir = argv[++i];
    else if (arg.startsWith("--data-dir=")) dataDir = arg.slice("--data-dir=".length);
    else if (arg === "--data-dir" && argv[i + 1]) dataDir = argv[++i];
    else if (arg.startsWith("--app_html=")) appHtmlPath = arg.slice("--app_html=".length);
    else if (arg === "--app_html" && argv[i + 1]) appHtmlPath = argv[++i];
  }

  return { port, host, dataDir, appHtmlPath };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    if (chunks.reduce((acc, b) => acc + b.length, 0) > 1024 * 1024) {
      throw new Error("Request body too large");
    }
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

function main() {
  const { port, host, dataDir, appHtmlPath } = parseArgs(process.argv.slice(2));
  const store = new GameStore(dataDir);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        const html = readFileSync(appHtmlPath, "utf8");
        const webFlag = `<script>window.__CHESS_WEB_MODE__ = true;</script>\n</head>`;
        const injected = html.includes("</head>") ? html.replace("</head>", () => webFlag) : html;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(injected);
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true, dataDir });
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice("/api/".length);
        const args = await readJsonBody(req);

        switch (action) {
          case "app_get_state": {
            const snapshot = store.getSnapshot();
            if (
              typeof args.knownGameId === "string" &&
              typeof args.knownVersion === "number" &&
              snapshot.gameId === args.knownGameId &&
              snapshot.version === args.knownVersion
            ) {
              sendJson(res, 200, {
                structuredContent: {
                  unchanged: true,
                  gameId: snapshot.gameId,
                  version: snapshot.version,
                },
              });
            } else {
              sendJson(res, 200, { structuredContent: snapshot });
            }
            return;
          }

          case "app_make_move": {
            const { snapshot } = store.makeMove({
              from: typeof args.from === "string" ? args.from : undefined,
              to: typeof args.to === "string" ? args.to : undefined,
              move: typeof args.move === "string" ? args.move : undefined,
              promotion: typeof args.promotion === "string" ? (args.promotion as PieceType) : undefined,
              actor: "human",
              enforceTurn: !Boolean(args.freePlay),
            });
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          case "app_new_game": {
            const snapshot = store.newGame({
              humanColor:
                typeof args.humanColor === "string"
                  ? (args.humanColor as HumanColorSetting)
                  : undefined,
              fen: typeof args.fen === "string" ? args.fen : undefined,
              title: typeof args.title === "string" ? args.title : undefined,
            });
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          case "app_undo_move": {
            const plies = typeof args.plies === "number" ? args.plies : 1;
            const snapshot = store.undoMoves(plies);
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          case "app_resign": {
            const snapshot = store.resign("human");
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          case "app_offer_draw": {
            const snapshot = store.offerOrAcceptDraw("human");
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          case "app_decline_draw": {
            const snapshot = store.declineDraw();
            sendJson(res, 200, { structuredContent: snapshot });
            return;
          }

          default:
            sendJson(res, 404, { isError: true, error: `Unknown endpoint: ${action}` });
            return;
        }
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { isError: true, error: msg });
    }
  });

  server.listen(port, host, () => {
    console.log(`MCP Chess Web UI running at http://${host}:${port}`);
    console.log(`Shared game state: ${resolve(dataDir, "current-game.json")}`);
  });
}

main();
