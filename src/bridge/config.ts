import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 41925;

export interface BridgeConfig {
  host: string;
  port: number;
  secret: string;
  configDir: string;
  configPath: string;
  uploadsDir: string;
  allowedExtensionIds: string[];
  extraUploadDirs: string[];
}

interface StoredConfigFile {
  port?: number;
  secret?: string;
  allowedExtensionIds?: string[];
  extraUploadDirs?: string[];
}

const SENSITIVE_UPLOAD_PATH_SEGMENTS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.env',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'keychain',
  '.git-credentials',
  '.npmrc',
  '.netrc'
];

export function expandLeadingTilde(rawPath: string): string {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function getConfigDir(): string {
  const envDir = process.env.AGY_CHROME_CONFIG_DIR?.trim();
  return envDir || path.join(os.homedir(), '.gemini', 'antigravity-in-chrome');
}

function writeConfigFile(configPath: string, data: StoredConfigFile): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

export function loadOrCreateBridgeConfig(): BridgeConfig {
  const configDir = getConfigDir();
  const configPath = path.join(configDir, 'config.json');
  const uploadsDir = path.join(configDir, 'uploads');

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });

  let stored: StoredConfigFile = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as StoredConfigFile;
      if (parsed && typeof parsed === 'object') {
        stored = parsed;
      }
    } catch {
      stored = {};
    }
  }

  const rawEnvPort = process.env.AGY_CHROME_PORT?.trim();
  const envPort = rawEnvPort !== undefined && rawEnvPort !== '' ? Number(rawEnvPort) : undefined;
  const port =
    envPort !== undefined && Number.isInteger(envPort) && envPort >= 0 && envPort <= 65535
      ? envPort
      : typeof stored.port === 'number' && Number.isInteger(stored.port) && stored.port > 0
        ? stored.port
        : DEFAULT_BRIDGE_PORT;

  const envSecret = process.env.AGY_CHROME_SECRET?.trim();
  const secret =
    envSecret ||
    (typeof stored.secret === 'string' && stored.secret.trim().length >= 32
      ? stored.secret.trim()
      : crypto.randomBytes(32).toString('hex'));

  const allowedExtensionIds = Array.isArray(stored.allowedExtensionIds)
    ? stored.allowedExtensionIds.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const extraUploadDirs = Array.isArray(stored.extraUploadDirs)
    ? stored.extraUploadDirs.map((s) => String(s).trim()).filter(Boolean)
    : [];

  const persistPort =
    typeof stored.port === 'number' && stored.port > 0
      ? stored.port
      : port > 0
        ? port
        : DEFAULT_BRIDGE_PORT;

  if (
    !fs.existsSync(configPath) ||
    stored.secret !== secret ||
    !Array.isArray(stored.allowedExtensionIds)
  ) {
    writeConfigFile(configPath, {
      port: persistPort,
      secret,
      allowedExtensionIds,
      extraUploadDirs
    });
  }

  return {
    host: DEFAULT_BRIDGE_HOST,
    port,
    secret,
    configDir,
    configPath,
    uploadsDir,
    allowedExtensionIds,
    extraUploadDirs
  };
}

export function persistAllowedExtensionId(config: BridgeConfig, extensionId: string): void {
  const cleaned = extensionId.trim();
  if (!cleaned) return;
  if (!config.allowedExtensionIds.includes(cleaned)) {
    config.allowedExtensionIds.push(cleaned);
  }
  const storedPort = config.port > 0 ? config.port : DEFAULT_BRIDGE_PORT;
  writeConfigFile(config.configPath, {
    port: storedPort,
    secret: config.secret,
    allowedExtensionIds: config.allowedExtensionIds,
    extraUploadDirs: config.extraUploadDirs
  });
}

export function resetPinnedExtensionIds(config: BridgeConfig): void {
  config.allowedExtensionIds = [];
  const storedPort = config.port > 0 ? config.port : DEFAULT_BRIDGE_PORT;
  writeConfigFile(config.configPath, {
    port: storedPort,
    secret: config.secret,
    allowedExtensionIds: [],
    extraUploadDirs: config.extraUploadDirs
  });
}

export function syncExtensionSecretFile(
  config: BridgeConfig,
  customSecretFilePath?: string
): string | null {
  const targetPath =
    customSecretFilePath ||
    path.resolve(import.meta.dirname, '..', '..', 'dist', 'extension', 'local-secret.json');
  const targetDir = path.dirname(targetPath);
  if (!fs.existsSync(targetDir)) {
    return null;
  }
  const payload = {
    port: config.port > 0 ? config.port : DEFAULT_BRIDGE_PORT,
    secret: config.secret
  };
  fs.writeFileSync(targetPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    // ignore
  }
  return targetPath;
}

export function rotateBridgeSecret(): { config: BridgeConfig; syncedSecretPath: string | null } {
  const current = loadOrCreateBridgeConfig();
  const nextSecret = crypto.randomBytes(32).toString('hex');
  current.secret = nextSecret;
  writeConfigFile(current.configPath, {
    port: current.port > 0 ? current.port : DEFAULT_BRIDGE_PORT,
    secret: nextSecret,
    allowedExtensionIds: current.allowedExtensionIds,
    extraUploadDirs: current.extraUploadDirs
  });
  const syncedSecretPath = syncExtensionSecretFile(current);
  return { config: current, syncedSecretPath };
}

function hasSensitiveSegment(targetPath: string): boolean {
  const lower = targetPath.toLowerCase();
  const segments = lower.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_UPLOAD_PATH_SEGMENTS.includes(seg)) {
      return true;
    }
    if (seg.startsWith('.env.') || seg === '.env') {
      return true;
    }
  }
  return false;
}

function isWithinDir(filePath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, filePath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function validateUploadFiles(filePaths: string[], config: BridgeConfig): string[] {
  if (!Array.isArray(filePaths) || filePaths.length === 0) {
    throw new Error('At least one local file path is required.');
  }

  fs.mkdirSync(config.uploadsDir, { recursive: true, mode: 0o700 });

  const allowedBaseDirsReal: string[] = [];
  for (const rawDir of [config.uploadsDir, ...config.extraUploadDirs]) {
    const expanded = expandLeadingTilde(rawDir);
    if (!expanded) continue;
    try {
      if (fs.existsSync(expanded) && fs.statSync(expanded).isDirectory()) {
        allowedBaseDirsReal.push(fs.realpathSync(expanded));
      }
    } catch {
      // ignore unreachable extra dir
    }
  }

  const validated: string[] = [];
  for (const rawPath of filePaths) {
    const expanded = expandLeadingTilde(rawPath);
    if (!expanded) {
      throw new Error('Empty file path is not allowed.');
    }

    if (hasSensitiveSegment(expanded)) {
      throw new Error(`Upload path rejected (sensitive file/directory): ${expanded}`);
    }

    const abs = path.resolve(expanded);
    if (!fs.existsSync(abs)) {
      throw new Error(`Upload file not found: ${abs}`);
    }

    const real = fs.realpathSync(abs);
    if (hasSensitiveSegment(real)) {
      throw new Error(`Upload target rejected (sensitive resolved path): ${real}`);
    }

    const stat = fs.statSync(real);
    if (!stat.isFile()) {
      throw new Error(`Upload path is not a regular file: ${real}`);
    }

    const insideAllowed = allowedBaseDirsReal.some((baseDir) => isWithinDir(real, baseDir));
    if (!insideAllowed) {
      throw new Error(
        `Upload file "${real}" must be placed inside the staging directory "${config.uploadsDir}" (symlinks escaping the staging directory are blocked).`
      );
    }

    validated.push(real);
  }

  return validated;
}
