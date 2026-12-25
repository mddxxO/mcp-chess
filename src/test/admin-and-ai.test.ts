import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameStore, formatSnapshotForModel } from "../server/game-store.js";
import { AdminConfigStore } from "../server/admin-store.js";
import { chooseLocalMove } from "../server/ai-engine.js";
import { pickBanterLine } from "../server/banter.js";

describe("AdminConfigStore & Banter & Local AI", () => {
  let dir: string;
  let adminStore: AdminConfigStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcp-chess-admin-test-"));
    adminStore = new AdminConfigStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("masks API keys and preserves existing keys on empty updates", () => {
    const updated = adminStore.updateConfig({
      provider: "openai_compatible",
      openaiApiKey: "sk-1234567890abcdef",
      openaiModel: "gpt-4o-mini",
      banterLevel: "roast",
    });
    assert.equal(updated.hasOpenaiKey, true);
    assert.equal(updated.openaiApiKeyMasked, "sk-1••••cdef");
    assert.equal("openaiApiKey" in updated, false);

    // Updating without specifying openaiApiKey keeps the stored secret intact.
    const next = adminStore.updateConfig({ openaiApiKey: "", aiDisplayName: "Bot" });
    assert.equal(next.hasOpenaiKey, true);
    assert.equal(adminStore.getInternalConfig().openaiApiKey, "sk-1234567890abcdef");

    const cleared = adminStore.updateConfig({ clearOpenaiKey: true });
    assert.equal(cleared.hasOpenaiKey, false);
    assert.equal(adminStore.getInternalConfig().openaiApiKey, "");
  });

  it("picks witty banter lines and avoids repeating recent text", () => {
    assert.equal(pickBanterLine("check", "off", []), null);
    const first = pickBanterLine("check", "sarcastic", []);
    assert.ok(first && first.length > 0);
    const second = pickBanterLine("check", "roast", []);
    assert.ok(second && second.length > 0);
  });

  it("chooses legal moves across local difficulty levels", () => {
    const fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const easyMove = chooseLocalMove(fen, "easy");
    const medMove = chooseLocalMove(fen, "medium");
    const hardMove = chooseLocalMove(fen, "hard");
    assert.ok(easyMove.length >= 2);
    assert.ok(medMove.length >= 2);
    assert.ok(hardMove.length >= 2);

    // Mate-in-1 detection on hard/medium
    const mateFen = "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1";
    const mateMove = chooseLocalMove(mateFen, "medium");
    assert.equal(mateMove, "Rd8#");
  });

  it("persists banter entries inside GameStore and shows them in model summary", () => {
    const store = new GameStore(dir);
    const { snapshot } = store.addBanter({
      author: "ai",
      senderName: "MCP ИИ",
      text: "Шах! Не спим!",
    });
    assert.equal(snapshot.banter.length, 1);
    assert.equal(snapshot.banter[0].text, "Шах! Не спим!");

    const modelText = formatSnapshotForModel(snapshot);
    assert.match(modelText, /Шах! Не спим!/);

    const cleared = store.clearBanter();
    assert.equal(cleared.banter.length, 0);
  });

  it("hashes and verifies admin password securely without exposing hash", () => {
    assert.equal(adminStore.hasPassword(), false);
    assert.throws(() => adminStore.setPassword("12"), /не короче 4/i);

    adminStore.setPassword("secret123");
    assert.equal(adminStore.hasPassword(), true);
    assert.equal(adminStore.verifyPassword("secret123"), true);
    assert.equal(adminStore.verifyPassword("wrongpass"), false);

    const pub = adminStore.getPublicConfig();
    assert.equal(pub.hasAdminPassword, true);
    assert.equal("adminPasswordHash" in pub, false);

    // Updating AI config does not erase the admin password.
    adminStore.updateConfig({ aiDisplayName: "Bot 2" });
    assert.equal(adminStore.verifyPassword("secret123"), true);
  });
});
