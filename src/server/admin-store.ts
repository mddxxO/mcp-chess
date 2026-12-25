import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import type {
  AdminConfig,
  AiProviderType,
  BanterLevel,
  LocalDifficulty,
  PublicAdminConfig,
} from "../shared/types.js";

export const DEFAULT_ADMIN_CONFIG: AdminConfig = {
  provider: "mcp",
  aiDisplayName: "MCP ИИ",
  localDifficulty: "medium",
  openaiBaseUrl: "https://api.openai.com/v1",
  openaiModel: "gpt-4o-mini",
  openaiApiKey: "",
  anthropicBaseUrl: "https://api.anthropic.com",
  anthropicModel: "claude-3-5-sonnet-latest",
  anthropicApiKey: "",
  systemPrompt:
    "Ты сильный и остроумный шахматный соперник. Выбирай легальный сильный ход и добавляй короткий живой подкол или комментарий на русском языке (1 предложение).",
  temperature: 0.5,
  autoReply: true,
  banterEnabled: true,
  banterLevel: "sarcastic",
  banterOnHumanMoves: false,
};

interface PersistedAdminFile extends AdminConfig {
  /** Format: "scrypt:<saltHex>:<hashHex>" */
  adminPasswordHash?: string;
}

function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function isProvider(v: unknown): v is AiProviderType {
  return v === "mcp" || v === "local" || v === "openai_compatible" || v === "anthropic";
}

function isDifficulty(v: unknown): v is LocalDifficulty {
  return v === "easy" || v === "medium" || v === "hard";
}

function isBanterLevel(v: unknown): v is BanterLevel {
  return v === "off" || v === "friendly" || v === "sarcastic" || v === "roast";
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPasswordHash(password: string, stored: string | undefined): boolean {
  if (!stored || !stored.startsWith("scrypt:")) return false;
  const parts = stored.split(":");
  if (parts.length !== 3) return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, "hex");
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export class AdminConfigStore {
  private readonly filePath: string;
  private data: PersistedAdminFile;

  constructor(dataDir: string, initialPassword?: string) {
    mkdirSync(dataDir, { recursive: true });
    this.filePath = resolve(dataDir, "admin-config.json");
    this.data = this.load();

    // Seed password from CLI/env only if not already configured on disk.
    if (!this.data.adminPasswordHash && initialPassword && initialPassword.trim().length >= 4) {
      this.setPassword(initialPassword.trim());
    }
  }

  private load(): PersistedAdminFile {
    if (!existsSync(this.filePath)) {
      return { ...DEFAULT_ADMIN_CONFIG };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PersistedAdminFile>;
      return {
        provider: isProvider(raw.provider) ? raw.provider : DEFAULT_ADMIN_CONFIG.provider,
        aiDisplayName:
          typeof raw.aiDisplayName === "string" && raw.aiDisplayName.trim()
            ? raw.aiDisplayName.trim()
            : DEFAULT_ADMIN_CONFIG.aiDisplayName,
        localDifficulty: isDifficulty(raw.localDifficulty)
          ? raw.localDifficulty
          : DEFAULT_ADMIN_CONFIG.localDifficulty,
        openaiBaseUrl:
          typeof raw.openaiBaseUrl === "string" && raw.openaiBaseUrl.trim()
            ? raw.openaiBaseUrl.trim().replace(/\/+$/, "")
            : DEFAULT_ADMIN_CONFIG.openaiBaseUrl,
        openaiModel:
          typeof raw.openaiModel === "string" && raw.openaiModel.trim()
            ? raw.openaiModel.trim()
            : DEFAULT_ADMIN_CONFIG.openaiModel,
        openaiApiKey: typeof raw.openaiApiKey === "string" ? raw.openaiApiKey : "",
        anthropicBaseUrl:
          typeof raw.anthropicBaseUrl === "string" && raw.anthropicBaseUrl.trim()
            ? raw.anthropicBaseUrl.trim().replace(/\/+$/, "")
            : DEFAULT_ADMIN_CONFIG.anthropicBaseUrl,
        anthropicModel:
          typeof raw.anthropicModel === "string" && raw.anthropicModel.trim()
            ? raw.anthropicModel.trim()
            : DEFAULT_ADMIN_CONFIG.anthropicModel,
        anthropicApiKey: typeof raw.anthropicApiKey === "string" ? raw.anthropicApiKey : "",
        systemPrompt:
          typeof raw.systemPrompt === "string"
            ? raw.systemPrompt
            : DEFAULT_ADMIN_CONFIG.systemPrompt,
        temperature:
          typeof raw.temperature === "number" && Number.isFinite(raw.temperature)
            ? Math.min(2, Math.max(0, raw.temperature))
            : DEFAULT_ADMIN_CONFIG.temperature,
        autoReply: typeof raw.autoReply === "boolean" ? raw.autoReply : DEFAULT_ADMIN_CONFIG.autoReply,
        banterEnabled:
          typeof raw.banterEnabled === "boolean"
            ? raw.banterEnabled
            : DEFAULT_ADMIN_CONFIG.banterEnabled,
        banterLevel: isBanterLevel(raw.banterLevel)
          ? raw.banterLevel
          : DEFAULT_ADMIN_CONFIG.banterLevel,
        banterOnHumanMoves:
          typeof raw.banterOnHumanMoves === "boolean"
            ? raw.banterOnHumanMoves
            : DEFAULT_ADMIN_CONFIG.banterOnHumanMoves,
        adminPasswordHash:
          typeof raw.adminPasswordHash === "string" && raw.adminPasswordHash.startsWith("scrypt:")
            ? raw.adminPasswordHash
            : undefined,
      };
    } catch {
      return { ...DEFAULT_ADMIN_CONFIG };
    }
  }

  private persist(next: PersistedAdminFile): void {
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(next, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
    this.data = next;
  }

  public hasPassword(): boolean {
    this.data = this.load();
    return Boolean(this.data.adminPasswordHash);
  }

  public verifyPassword(password: string): boolean {
    this.data = this.load();
    return verifyPasswordHash(password, this.data.adminPasswordHash);
  }

  public setPassword(newPassword: string): void {
    const clean = newPassword.trim();
    if (clean.length < 4) {
      throw new Error("Пароль должен быть не короче 4 символов.");
    }
    this.data = this.load();
    const next: PersistedAdminFile = {
      ...this.data,
      adminPasswordHash: hashPassword(clean),
    };
    this.persist(next);
  }

  public getInternalConfig(): AdminConfig {
    this.data = this.load();
    const { adminPasswordHash: _ignored, ...rest } = this.data;
    return { ...rest };
  }

  public getPublicConfig(): PublicAdminConfig {
    const c = this.getInternalConfig();
    return {
      provider: c.provider,
      aiDisplayName: c.aiDisplayName,
      localDifficulty: c.localDifficulty,
      openaiBaseUrl: c.openaiBaseUrl,
      openaiModel: c.openaiModel,
      hasOpenaiKey: Boolean(c.openaiApiKey.trim()),
      openaiApiKeyMasked: maskSecret(c.openaiApiKey),
      anthropicBaseUrl: c.anthropicBaseUrl,
      anthropicModel: c.anthropicModel,
      hasAnthropicKey: Boolean(c.anthropicApiKey.trim()),
      anthropicApiKeyMasked: maskSecret(c.anthropicApiKey),
      systemPrompt: c.systemPrompt,
      temperature: c.temperature,
      autoReply: c.autoReply,
      banterEnabled: c.banterEnabled,
      banterLevel: c.banterLevel,
      banterOnHumanMoves: c.banterOnHumanMoves,
      hasAdminPassword: this.hasPassword(),
    };
  }

  public updateConfig(
    patch: Partial<AdminConfig> & {
      clearOpenaiKey?: boolean;
      clearAnthropicKey?: boolean;
    },
  ): PublicAdminConfig {
    this.data = this.load();
    const current = this.data;
    const next: PersistedAdminFile = {
      ...current,
      provider: isProvider(patch.provider) ? patch.provider : current.provider,
      aiDisplayName:
        typeof patch.aiDisplayName === "string" && patch.aiDisplayName.trim()
          ? patch.aiDisplayName.trim().slice(0, 60)
          : current.aiDisplayName,
      localDifficulty: isDifficulty(patch.localDifficulty)
        ? patch.localDifficulty
        : current.localDifficulty,
      openaiBaseUrl:
        typeof patch.openaiBaseUrl === "string" && patch.openaiBaseUrl.trim()
          ? patch.openaiBaseUrl.trim().replace(/\/+$/, "")
          : current.openaiBaseUrl,
      openaiModel:
        typeof patch.openaiModel === "string" && patch.openaiModel.trim()
          ? patch.openaiModel.trim()
          : current.openaiModel,
      openaiApiKey: patch.clearOpenaiKey
        ? ""
        : typeof patch.openaiApiKey === "string" && patch.openaiApiKey.trim()
          ? patch.openaiApiKey.trim()
          : current.openaiApiKey,
      anthropicBaseUrl:
        typeof patch.anthropicBaseUrl === "string" && patch.anthropicBaseUrl.trim()
          ? patch.anthropicBaseUrl.trim().replace(/\/+$/, "")
          : current.anthropicBaseUrl,
      anthropicModel:
        typeof patch.anthropicModel === "string" && patch.anthropicModel.trim()
          ? patch.anthropicModel.trim()
          : current.anthropicModel,
      anthropicApiKey: patch.clearAnthropicKey
        ? ""
        : typeof patch.anthropicApiKey === "string" && patch.anthropicApiKey.trim()
          ? patch.anthropicApiKey.trim()
          : current.anthropicApiKey,
      systemPrompt:
        typeof patch.systemPrompt === "string"
          ? patch.systemPrompt.slice(0, 2000)
          : current.systemPrompt,
      temperature:
        typeof patch.temperature === "number" && Number.isFinite(patch.temperature)
          ? Math.min(2, Math.max(0, patch.temperature))
          : current.temperature,
      autoReply: typeof patch.autoReply === "boolean" ? patch.autoReply : current.autoReply,
      banterEnabled:
        typeof patch.banterEnabled === "boolean" ? patch.banterEnabled : current.banterEnabled,
      banterLevel: isBanterLevel(patch.banterLevel) ? patch.banterLevel : current.banterLevel,
      banterOnHumanMoves:
        typeof patch.banterOnHumanMoves === "boolean"
          ? patch.banterOnHumanMoves
          : current.banterOnHumanMoves,
      adminPasswordHash: current.adminPasswordHash,
    };

    this.persist(next);
    return this.getPublicConfig();
  }
}
