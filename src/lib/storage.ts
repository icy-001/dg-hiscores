import fs from 'node:fs';
import path from 'node:path';
import type {
  CurationFile,
  HistoryFile,
  RawSnapshot,
  RegistryFile,
  RenameSuggestionsFile,
  SiteData,
} from './types.js';
import { createInitialCuration } from './engine/curation.js';
import { createEmptyHistory, createEmptyRegistry } from './engine/processor.js';

export interface DataPaths {
  rootDir: string;
  manualDir: string;
  generatedDir: string;
  curationPath: string;
  latestRawPath: string;
  registryPath: string;
  historyPath: string;
  renameSuggestionsPath: string;
  siteDataPath: string;
}

export function getDataPaths(rootDir = process.cwd()): DataPaths {
  const resolvedRoot = path.resolve(rootDir);
  const manualDir = path.join(resolvedRoot, 'data', 'manual');
  const generatedDir = path.join(resolvedRoot, 'data', 'generated');
  return {
    rootDir: resolvedRoot,
    manualDir,
    generatedDir,
    curationPath: path.join(manualDir, 'curation.json'),
    latestRawPath: path.join(generatedDir, 'latest-raw.json'),
    registryPath: path.join(generatedDir, 'registry.json'),
    historyPath: path.join(generatedDir, 'history.json'),
    renameSuggestionsPath: path.join(generatedDir, 'rename-suggestions.json'),
    siteDataPath: path.join(generatedDir, 'site-data.json'),
  };
}

/**
 * Atomic JSON file write (write temp file in same directory, then rename)
 * so interrupted writes never corrupt stored data.
 */
export function writeJsonAtomic(filePath: string, data: unknown, pretty = true): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = pretty ? JSON.stringify(data, null, 2) + '\n' : JSON.stringify(data);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as T;
}

export function loadOrInitCuration(paths: DataPaths): CurationFile {
  const existing = readJsonIfExists<CurationFile>(paths.curationPath);
  if (existing) {
    // Gracefully normalize legacy player entries that predate explicit mainAccountId
    for (const player of existing.players) {
      if ((!player.mainAccountId || !player.accountIds.includes(player.mainAccountId)) && player.accountIds.length > 0) {
        player.mainAccountId = player.accountIds[0]!;
      }
    }
    return existing;
  }
  const initial = createInitialCuration();
  writeJsonAtomic(paths.curationPath, initial, true);
  return initial;
}

export function loadStore(paths: DataPaths): {
  curation: CurationFile;
  latestRaw: RawSnapshot | null;
  registry: RegistryFile;
  history: HistoryFile;
  suggestions: RenameSuggestionsFile;
} {
  const curation = loadOrInitCuration(paths);
  const latestRaw = readJsonIfExists<RawSnapshot>(paths.latestRawPath);
  const registry = readJsonIfExists<RegistryFile>(paths.registryPath) ?? createEmptyRegistry();
  const history = readJsonIfExists<HistoryFile>(paths.historyPath) ?? createEmptyHistory();
  const suggestions = readJsonIfExists<RenameSuggestionsFile>(paths.renameSuggestionsPath) ?? {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    suggestions: [],
  };
  return { curation, latestRaw, registry, history, suggestions };
}

export function saveGeneratedStore(
  paths: DataPaths,
  data: {
    latestRaw: RawSnapshot;
    registry: RegistryFile;
    history: HistoryFile;
    suggestions: RenameSuggestionsFile;
    siteData: SiteData;
  }
): void {
  // Never touches data/manual/curation.json!
  writeJsonAtomic(paths.latestRawPath, data.latestRaw, true);
  writeJsonAtomic(paths.registryPath, data.registry, true);
  writeJsonAtomic(paths.historyPath, data.history, true);
  writeJsonAtomic(paths.renameSuggestionsPath, data.suggestions, true);
  writeJsonAtomic(paths.siteDataPath, data.siteData, false);
}
