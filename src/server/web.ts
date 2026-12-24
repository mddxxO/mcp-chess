#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { GameStore } from "./game-store.js";
import { AdminConfigStore } from "./admin-store.js";
import {
  buildAutoBanterForAiMove,
  generateAiDecision,
  generateStandaloneBanter,
  testAiProvider,
} from "./ai-engine.js";
import { classifyHumanMoveEvent, pickBanterLine } from "./banter.js";
import type {
  AdminConfig,
  AiRunnerStatus,
  BanterAuthor,
  GameStateSnapshot,
  HumanColorSetting,
  PieceType,
  ViewMode,
} from "../shared/types.js";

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

function enrichSnapshot(snapshot: GameStateSnapshot, adminStore: AdminConfigStore): GameStateSnapshot {
  const cfg = adminStore.getInternalConfig();
  return {
    ...snapshot,
    aiName: cfg.aiDisplayName || "ИИ",
  };
}

function main() {
  const { port, host, dataDir, appHtmlPath } = parseArgs(process.argv.slice(2));
  const store = new GameStore(dataDir);
  const adminStore = new AdminConfigStore(dataDir);

  let aiThinking = false;
  let lastAiMoveAt: string | null = null;
  let lastAiLatencyMs: number | null = null;
  let lastAiError: string | null = null;

  function getRunnerStatus(): AiRunnerStatus {
    const cfg = adminStore.getInternalConfig();
    return {
      thinking: aiThinking,
      provider: cfg.provider,
      aiDisplayName: cfg.aiDisplayName,
      lastMoveAt: lastAiMoveAt,
      lastLatencyMs: lastAiLatencyMs,
      lastError: lastAiError,
    };
  }

  async function runConfiguredAiMove(forceEvenInMcp = false): Promise<GameStateSnapshot> {
    if (aiThinking) {
      throw new Error("ИИ уже думает над ходом.");
    }
    const cfg = adminStore.getInternalConfig();
    if (!forceEvenInMcp && cfg.provider === "mcp") {
      return enrichSnapshot(store.getSnapshot(), adminStore);
    }

    const before = store.getSnapshot();
    if (before.status !== "active" || before.turn !== before.aiColor) {
      return enrichSnapshot(before, adminStore);
    }

    const materialBeforeForAi =
      before.aiColor === "w"
        ? before.captured.materialAdvantage
        : -before.captured.materialAdvantage;

    aiThinking = true;
    lastAiError = null;
    try {
      const decision = await generateAiDecision(before, cfg);
      const latestCheck = store.getSnapshot();
      // Ensure position didn't change while the external LLM was thinking.
      if (latestCheck.gameId !== before.gameId || latestCheck.version !== before.version) {
        return enrichSnapshot(latestCheck, adminStore);
      }

      const result = store.makeMove({
        move: decision.move,
        actor: "ai",
        enforceTurn: true,
      });
      let after = result.snapshot;
      lastAiMoveAt = new Date().toISOString();
      lastAiLatencyMs = decision.latencyMs;

      const lastRecord = after.history[after.history.length - 1];
      const banterText =
        decision.banter ||
        buildAutoBanterForAiMove(
          after,
          result.playedSan,
          lastRecord?.captured,
          lastRecord?.promotion,
          materialBeforeForAi,
          cfg,
        );

      if (banterText) {
        after = store.addBanter({
          author: "ai",
          senderName: cfg.aiDisplayName || "ИИ",
          text: banterText,
          movePly: after.history.length,
          tag: decision.usedFallback ? "fallback" : cfg.provider,
        }).snapshot;
      }

      return enrichSnapshot(after, adminStore);
    } catch (err) {
      lastAiError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      aiThinking = false;
    }
  }

  function maybeScheduleAutoAiReply() {
    const cfg = adminStore.getInternalConfig();
    if (!cfg.autoReply || cfg.provider === "mcp" || aiThinking) return;
    const snap = store.getSnapshot();
    if (snap.status !== "active" || snap.turn !== snap.aiColor) return;

    setTimeout(() => {
      void runConfiguredAiMove(false).catch((err) => {
        console.error("[mcp-chess-web] Auto AI error:", err);
      });
    }, 180);
  }

  function maybeReactToHumanMove(after: GameStateSnapshot) {
    const cfg = adminStore.getInternalConfig();
    if (!cfg.banterEnabled || cfg.banterLevel === "off") return;
    if (!cfg.banterOnHumanMoves && cfg.provider !== "mcp") return;
    // In MCP mode, let auto reactions trigger only on dramatic events (check/mate/draw/castling/promotion) when enabled.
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
        store.addBanter({
          author: "ai",
          senderName: cfg.aiDisplayName || "ИИ",
          text,
          movePly: after.history.length,
          tag: "auto",
        });
      }
    }
  }

  function serveHtml(res: ServerResponse, mode: ViewMode) {
    const html = readFileSync(appHtmlPath, "utf8");
    const flag = `<script>window.__CHESS_WEB_MODE__ = true; window.__CHESS_VIEW_MODE__ = ${JSON.stringify(mode)};</script>\n</head>`;
    const injected = html.includes("</head>") ? html.replace("</head>", () => flag) : html;
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(injected);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || `${host}:${port}`}`);

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        serveHtml(res, "player");
        return;
      }

      if (req.method === "GET" && (url.pathname === "/watch" || url.pathname === "/spectator")) {
        serveHtml(res, "watch");
        return;
      }

      if (req.method === "GET" && url.pathname === "/admin") {
        serveHtml(res, "admin");
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        sendJson(res, 200, { ok: true, dataDir, runner: getRunnerStatus() });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/admin/state") {
        const snapshot = enrichSnapshot(store.getSnapshot(), adminStore);
        sendJson(res, 200, {
          snapshot,
          config: adminStore.getPublicConfig(),
          runner: getRunnerStatus(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/config") {
        const body = await readJsonBody(req);
        const updated = adminStore.updateConfig(body as Partial<AdminConfig> & {
          clearOpenaiKey?: boolean;
          clearAnthropicKey?: boolean;
        });
        lastAiError = null;
        sendJson(res, 200, {
          config: updated,
          runner: getRunnerStatus(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/test-ai") {
        const body = await readJsonBody(req);
        // Allow testing unsaved form values by merging with stored config without persisting secrets.
        const current = adminStore.getInternalConfig();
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
        sendJson(res, 200, result);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/ai-move") {
        const snapshot = await runConfiguredAiMove(true);
        sendJson(res, 200, {
          snapshot,
          runner: getRunnerStatus(),
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/banter") {
        const body = await readJsonBody(req);
        const generate = Boolean(body.generate);
        const cfg = adminStore.getInternalConfig();
        if (generate) {
          const snap = store.getSnapshot();
          const text = await generateStandaloneBanter(snap, cfg);
          const { snapshot, entry } = store.addBanter({
            author: "ai",
            senderName: cfg.aiDisplayName || "ИИ",
            text,
            tag: "generated",
          });
          sendJson(res, 200, { snapshot: enrichSnapshot(snapshot, adminStore), entry });
          return;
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
              ? cfg.aiDisplayName || "ИИ"
              : undefined;
        const { snapshot, entry } = store.addBanter({ author, senderName, text, tag: "manual" });
        sendJson(res, 200, { snapshot: enrichSnapshot(snapshot, adminStore), entry });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/clear-banter") {
        const snapshot = enrichSnapshot(store.clearBanter(), adminStore);
        sendJson(res, 200, { snapshot });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/resign") {
        const body = await readJsonBody(req);
        const side = body.side === "ai" ? "ai" : "human";
        const snapshot = store.resign(side);
        const cfg = adminStore.getInternalConfig();
        if (cfg.banterEnabled && cfg.banterLevel !== "off") {
          const line = pickBanterLine(side === "human" ? "resign_human" : "resign_ai", cfg.banterLevel, snapshot.banter);
          if (line) {
            store.addBanter({ author: "ai", senderName: cfg.aiDisplayName || "ИИ", text: line, tag: "auto" });
          }
        }
        sendJson(res, 200, { snapshot: enrichSnapshot(store.getSnapshot(), adminStore) });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/admin/force-draw") {
        store.offerOrAcceptDraw("human");
        const snapshot = store.offerOrAcceptDraw("ai");
        sendJson(res, 200, { snapshot: enrichSnapshot(snapshot, adminStore) });
        return;
      }

      if (req.method === "POST" && url.pathname.startsWith("/api/")) {
        const action = url.pathname.slice("/api/".length);
        const args = await readJsonBody(req);

        switch (action) {
          case "app_get_state": {
            const snapshot = enrichSnapshot(store.getSnapshot(), adminStore);
            const runner = getRunnerStatus();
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
                  aiName: snapshot.aiName,
                  runner,
                },
              });
            } else {
              sendJson(res, 200, { structuredContent: snapshot, runner });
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
            maybeReactToHumanMove(snapshot);
            if (!Boolean(args.freePlay)) {
              maybeScheduleAutoAiReply();
            }
            sendJson(res, 200, {
              structuredContent: enrichSnapshot(store.getSnapshot(), adminStore),
              runner: getRunnerStatus(),
            });
            return;
          }

          case "app_new_game": {
            let snapshot = store.newGame({
              humanColor:
                typeof args.humanColor === "string"
                  ? (args.humanColor as HumanColorSetting)
                  : undefined,
              fen: typeof args.fen === "string" ? args.fen : undefined,
              title: typeof args.title === "string" ? args.title : undefined,
            });
            const cfg = adminStore.getInternalConfig();
            if (cfg.banterEnabled && cfg.banterLevel !== "off") {
              const opener = pickBanterLine("game_start", cfg.banterLevel, []);
              if (opener) {
                snapshot = store.addBanter({
                  author: "ai",
                  senderName: cfg.aiDisplayName || "ИИ",
                  text: opener,
                  movePly: 0,
                  tag: "start",
                }).snapshot;
              }
            }
            maybeScheduleAutoAiReply();
            sendJson(res, 200, {
              structuredContent: enrichSnapshot(snapshot, adminStore),
              runner: getRunnerStatus(),
            });
            return;
          }

          case "app_undo_move": {
            const plies = typeof args.plies === "number" ? args.plies : 1;
            const snapshot = enrichSnapshot(store.undoMoves(plies), adminStore);
            sendJson(res, 200, { structuredContent: snapshot, runner: getRunnerStatus() });
            return;
          }

          case "app_resign": {
            let snapshot = store.resign("human");
            const cfg = adminStore.getInternalConfig();
            if (cfg.banterEnabled && cfg.banterLevel !== "off") {
              const line = pickBanterLine("resign_human", cfg.banterLevel, snapshot.banter);
              if (line) {
                snapshot = store.addBanter({
                  author: "ai",
                  senderName: cfg.aiDisplayName || "ИИ",
                  text: line,
                  tag: "auto",
                }).snapshot;
              }
            }
            sendJson(res, 200, {
              structuredContent: enrichSnapshot(snapshot, adminStore),
              runner: getRunnerStatus(),
            });
            return;
          }

          case "app_offer_draw": {
            const snapshot = enrichSnapshot(store.offerOrAcceptDraw("human"), adminStore);
            sendJson(res, 200, { structuredContent: snapshot, runner: getRunnerStatus() });
            return;
          }

          case "app_decline_draw": {
            const snapshot = enrichSnapshot(store.declineDraw(), adminStore);
            sendJson(res, 200, { structuredContent: snapshot, runner: getRunnerStatus() });
            return;
          }

          case "app_send_comment": {
            const text = typeof args.text === "string" ? args.text : "";
            const { snapshot } = store.addBanter({
              author: "human",
              senderName: "Игрок",
              text,
            });
            sendJson(res, 200, {
              structuredContent: enrichSnapshot(snapshot, adminStore),
              runner: getRunnerStatus(),
            });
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
    console.log(`MCP Chess Web UI running at:`);
    console.log(`  Player:    http://${host}:${port}/`);
    console.log(`  Spectator: http://${host}:${port}/watch`);
    console.log(`  Admin:     http://${host}:${port}/admin`);
    console.log(`Shared game state: ${resolve(dataDir, "current-game.json")}`);
  });
}

main();
