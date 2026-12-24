import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GameStore, formatSnapshotForModel } from "../server/game-store.js";

describe("GameStore", () => {
  let dir: string;
  let store: GameStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcp-chess-test-"));
    store = new GameStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("initializes a standard starting position with 20 legal moves", () => {
    const snap = store.getSnapshot();
    assert.equal(snap.status, "active");
    assert.equal(snap.turn, "w");
    assert.equal(snap.humanColor, "w");
    assert.equal(snap.aiColor, "b");
    assert.equal(snap.legalMoves.length, 20);
    assert.equal(snap.history.length, 0);
  });

  it("enforces turn ownership and accepts both SAN and UCI moves", () => {
    assert.throws(
      () => store.makeMove({ move: "e4", actor: "ai" }),
      /not ai's turn/i,
    );

    const r1 = store.makeMove({ move: "e2e4", actor: "human" });
    assert.equal(r1.playedSan, "e4");
    assert.equal(r1.playedUci, "e2e4");
    assert.equal(r1.snapshot.turn, "b");

    assert.throws(
      () => store.makeMove({ move: "e5", actor: "human" }),
      /not human's turn/i,
    );

    const r2 = store.makeMove({ move: "e5", actor: "ai" });
    assert.equal(r2.playedSan, "e5");
    assert.equal(r2.snapshot.history.length, 2);
    assert.equal(r2.snapshot.history[0].playedBy, "human");
    assert.equal(r2.snapshot.history[1].playedBy, "ai");
  });

  it("detects checkmate (Scholar's mate)", () => {
    store.newGame({ humanColor: "white" });
    store.makeMove({ move: "e4", actor: "human" });
    store.makeMove({ move: "e5", actor: "ai" });
    store.makeMove({ move: "Bc4", actor: "human" });
    store.makeMove({ move: "Nc6", actor: "ai" });
    store.makeMove({ move: "Qh5", actor: "human" });
    store.makeMove({ move: "Nf6", actor: "ai" });
    const finalMove = store.makeMove({ move: "Qxf7#", actor: "human" });

    assert.equal(finalMove.snapshot.status, "checkmate");
    assert.equal(finalMove.snapshot.winner, "w");
    assert.equal(finalMove.snapshot.inCheck, true);
    assert.equal(finalMove.snapshot.checkedKingSquare, "e8");
    assert.equal(finalMove.snapshot.legalMoves.length, 0);
  });

  it("supports pawn promotion from custom FEN", () => {
    store.newGame({
      humanColor: "white",
      fen: "7k/4P3/8/8/8/8/8/4K3 w - - 0 1",
    });
    const res = store.makeMove({ from: "e7", to: "e8", promotion: "q", actor: "human" });
    assert.equal(res.playedSan, "e8=Q+");
    assert.equal(res.playedUci, "e7e8q");
    assert.equal(res.snapshot.inCheck, true);
  });

  it("supports undo, draw agreement, and resignation", () => {
    store.makeMove({ move: "d4", actor: "human" });
    store.makeMove({ move: "d5", actor: "ai" });
    const afterUndo = store.undoMoves(2);
    assert.equal(afterUndo.history.length, 0);
    assert.equal(afterUndo.turn, "w");

    const offered = store.offerOrAcceptDraw("human");
    assert.equal(offered.drawOfferBy, "human");
    assert.equal(offered.status, "active");

    const agreed = store.offerOrAcceptDraw("ai");
    assert.equal(agreed.status, "draw_agreement");
    assert.equal(agreed.winner, null);

    // Undo clears draw agreement
    const reopened = store.undoMoves(1);
    assert.equal(reopened.status, "active");

    const resigned = store.resign("ai");
    assert.equal(resigned.status, "resigned");
    assert.equal(resigned.winner, "w");
  });

  it("persists game state across GameStore instances", () => {
    store.newGame({ humanColor: "black", title: "Persistence Test" });
    store.makeMove({ move: "Nf3", actor: "ai" });
    const reloaded = new GameStore(dir);
    const snap = reloaded.getSnapshot();
    assert.equal(snap.title, "Persistence Test");
    assert.equal(snap.humanColor, "b");
    assert.equal(snap.aiColor, "w");
    assert.equal(snap.history.length, 1);
    assert.equal(snap.lastMove?.san, "Nf3");

    const text = formatSnapshotForModel(snap);
    assert.match(text, /Persistence Test/);
    assert.match(text, /Last move: Nf3/);
  });
});
