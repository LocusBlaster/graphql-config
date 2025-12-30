import { statSync, promises as fsPromises } from 'fs';
import type { GraphQLSchema, DocumentNode } from 'graphql';
import type { LoadSchemaOptions } from '@graphql-tools/load';
import type { SchemaOutput } from './loaders.js';

type Pointer = string | { [key: string]: any } | Array<string | { [key: string]: any }>;

/**
 * Configuration for schema caching
 */
export interface SchemaCacheConfig {
  enabled: boolean;
  maxSize: number;
}

/**
 * Statistics for schema cache operations
 */
export interface SchemaCacheStats {
  hits: number;
  misses: number;
  entries: number;
}

/**
 * Internal cache entry storing schema data along with metadata
 */
interface CacheEntry {
  value: GraphQLSchema | DocumentNode | string;
  format: SchemaOutput;
  pointer: Pointer;
  optionsHash: string;
  fileStates: Map<string, { mtime: number; existed: boolean }>;
  accessTime: number;
  size: number;
}

/**
 * Normalizes a pointer to a consistent string representation for cache keys.
 * Handles strings, objects, and arrays by sorting keys and normalizing values.
 */
function normalizePointer(pointer: Pointer): string {
  if (typeof pointer === 'string') {
    return pointer.trim();
  }

  if (Array.isArray(pointer)) {
    return '[' + pointer.map(normalizePointer).sort().join(',') + ']';
  }

  if (typeof pointer === 'object' && pointer !== null) {
    const entries = Object.entries(pointer).map(([key, value]) => {
      const normalizedKey = key.trim();
      const normalizedValue = normalizePointerValue(value);
      return `${normalizedKey}:${normalizedValue}`;
    });
    return '{' + entries.sort().join(',') + '}';
  }

  return String(pointer);
}

/**
 * Normalizes a value within an object for consistent cache key generation.
 * Recursively handles nested objects by sorting their keys.
 */
function normalizePointerValue(value: any): string {
  if (typeof value === 'string') {
    return value.trim();
  }

  if (Array.isArray(value)) {
    return '[' + value.map(normalizePointerValue).sort().join(',') + ']';
  }

  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(([k, v]) => {
      return `${k.trim()}:${normalizePointerValue(v)}`;
    });
    return '{' + entries.sort().join(',') + '}';
  }

  return String(value);
}

/**
 * Creates a stable hash string from an options object.
 * Handles nested objects, arrays, and various value types.
 */
function hashOptions(options?: LoadSchemaOptions): string {
  if (!options) {
    return '';
  }

  const normalized: Record<string, any> = {};

  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || value === null) {
      continue;
    }

    if (typeof value === 'function') {
      continue;
    }

    if (Array.isArray(value)) {
      normalized[key] = value.map((item) => {
        if (typeof item === 'object' && item !== null) {
          return JSON.stringify(item, Object.keys(item).sort());
        }
        return item;
      });
    } else if (typeof value === 'object') {
      normalized[key] = JSON.stringify(value, Object.keys(value as object).sort());
    } else {
      normalized[key] = value;
    }
  }

  return btoa(JSON.stringify(normalized));
}

/**
 * Generates a unique cache key from pointer, format, and options.
 */
function generateCacheKey(pointer: Pointer, format: SchemaOutput, options?: LoadSchemaOptions): string {
  const normalizedPointer = normalizePointer(pointer);
  const optionsHash = hashOptions(options);
  return `${normalizedPointer}::${format}::${optionsHash}`;
}

/**
 * Extracts file paths from a pointer for modification time tracking.
 * Returns an array of file paths to monitor for changes.
 */
function extractFilePaths(pointer: Pointer): string[] {
  const paths: string[] = [];

  function extractRecursive(value: any): void {
    if (typeof value === 'string') {
      // Skip URL-like pointers
      if (!value.startsWith('http://') && !value.startsWith('https://')) {
        paths.push(value);
      }
    } else if (Array.isArray(value)) {
      value.forEach(extractRecursive);
    } else if (typeof value === 'object' && value !== null) {
      Object.values(value).forEach(extractRecursive);
    }
  }

  extractRecursive(pointer);
  return paths;
}

/**
 * Records file states (modification time and existence) for all files referenced by a pointer.
 */
function recordFileStates(pointer: Pointer): Map<string, { mtime: number; existed: boolean }> {
  const fileStates = new Map<string, { mtime: number; existed: boolean }>();
  const filePaths = extractFilePaths(pointer);

  for (const filePath of filePaths) {
    try {
      const stats = statSync(filePath);
      fileStates.set(filePath, { mtime: stats.mtimeMs, existed: true });
    } catch {
      // File doesn't exist - record with current time and mark as non-existent
      fileStates.set(filePath, { mtime: Date.now(), existed: false });
    }
  }

  return fileStates;
}

/**
 * Asynchronously records file states for all files referenced by a pointer.
 */
async function recordFileStatesAsync(
  pointer: Pointer,
): Promise<Map<string, { mtime: number; existed: boolean }>> {
  const fileStates = new Map<string, { mtime: number; existed: boolean }>();
  const filePaths = extractFilePaths(pointer);

  for (const filePath of filePaths) {
    try {
      const stats = await fsPromises.stat(filePath);
      fileStates.set(filePath, { mtime: stats.mtimeMs, existed: true });
    } catch {
      // File doesn't exist - record with current time and mark as non-existent
      fileStates.set(filePath, { mtime: Date.now(), existed: false });
    }
  }

  return fileStates;
}

/**
 * Checks if any files referenced by a pointer have been modified since the given file states.
 * A file is considered modified if:
 * - It existed before and doesn't exist now
 * - It existed before and has a newer modification time
 */
function hasFilesModified(
  pointer: Pointer,
  previousFileStates: Map<string, { mtime: number; existed: boolean }>,
): boolean {
  const filePaths = extractFilePaths(pointer);

  for (const filePath of filePaths) {
    const previousState = previousFileStates.get(filePath);

    if (!previousState) {
      // New file added - consider it a modification
      return true;
    }

    try {
      const currentStats = statSync(filePath);

      // File existed before and has been modified
      if (previousState.existed && currentStats.mtimeMs > previousState.mtime) {
        return true;
      }
    } catch {
      // File doesn't exist anymore - it was deleted
      if (previousState.existed) {
        return true;
      }
      // If it didn't exist before and still doesn't exist, no modification
    }
  }

  return false;
}

/**
 * Asynchronously checks if any files referenced by a pointer have been modified.
 */
async function hasFilesModifiedAsync(
  pointer: Pointer,
  previousFileStates: Map<string, { mtime: number; existed: boolean }>,
): Promise<boolean> {
  const filePaths = extractFilePaths(pointer);

  for (const filePath of filePaths) {
    const previousState = previousFileStates.get(filePath);

    if (!previousState) {
      // New file added - consider it a modification
      return true;
    }

    try {
      const currentStats = await fsPromises.stat(filePath);

      // File existed before and has been modified
      if (previousState.existed && currentStats.mtimeMs > previousState.mtime) {
        return true;
      }
    } catch {
      // File doesn't exist anymore - it was deleted
      if (previousState.existed) {
        return true;
      }
      // If it didn't exist before and still doesn't exist, no modification
    }
  }

  return false;
}

/**
 * LRU Schema Cache with automatic invalidation based on file modifications.
 * Supports configurable max size with LRU eviction.
 */
export class SchemaCache {
  private cache: Map<string, CacheEntry>;
  private accessOrder: string[];
  private config: SchemaCacheConfig;
  private hits: number = 0;
  private misses: number = 0;

  constructor(config?: Partial<SchemaCacheConfig>) {
    this.config = {
      enabled: config?.enabled ?? false,
      maxSize: config?.maxSize ?? 10,
    };
    this.cache = new Map();
    this.accessOrder = [];
  }

  /**
   * Gets the current cache configuration
   */
  getConfig(): SchemaCacheConfig {
    return { ...this.config };
  }

  /**
   * Updates the cache configuration at runtime
   */
  configure(config: Partial<SchemaCacheConfig>): void {
    this.config = { ...this.config, ...config };
    // If cache was disabled, clear the cache
    if (!this.config.enabled) {
      this.clear();
    }
  }

  /**
   * Gets current cache statistics
   */
  getStats(): SchemaCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      entries: this.cache.size,
    };
  }

  /**
   * Generates a cache key for the given parameters
   */
  createKey(pointer: Pointer, format: SchemaOutput, options?: LoadSchemaOptions): string {
    return generateCacheKey(pointer, format, options);
  }

  /**
   * Checks if caching is enabled
   */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /**
   * Retrieves a cached schema if available and valid.
   * Returns undefined if not cached or if source files have been modified.
   */
  get(
    pointer: Pointer,
    format: SchemaOutput,
    options?: LoadSchemaOptions,
  ): GraphQLSchema | DocumentNode | string | undefined {
    if (!this.config.enabled) {
      return undefined;
    }

    const key = generateCacheKey(pointer, format, options);
    const entry = this.cache.get(key);

    if (!entry) {
      this.misses++;
      return undefined;
    }

    // Check if source files have been modified
    if (hasFilesModified(pointer, entry.fileStates)) {
      this.cache.delete(key);
      this.removeFromAccessOrder(key);
      this.misses++;
      return undefined;
    }

    // Update access order for LRU
    this.updateAccessOrder(key);
    this.hits++;

    return entry.value;
  }

  /**
   * Asynchronously retrieves a cached schema if available and valid.
   */
  async getAsync(
    pointer: Pointer,
    format: SchemaOutput,
    options?: LoadSchemaOptions,
  ): Promise<GraphQLSchema | DocumentNode | string | undefined> {
    if (!this.config.enabled) {
      return undefined;
    }

    const key = generateCacheKey(pointer, format, options);
    const entry = this.cache.get(key);

    if (!entry) {
      this.misses++;
      return undefined;
    }

    // Check if source files have been modified (async check)
    if (await hasFilesModifiedAsync(pointer, entry.fileStates)) {
      this.cache.delete(key);
      this.removeFromAccessOrder(key);
      this.misses++;
      return undefined;
    }

    // Update access order for LRU
    this.updateAccessOrder(key);
    this.hits++;

    return entry.value;
  }

  /**
   * Stores a schema in the cache.
   */
  set(
    pointer: Pointer,
    format: SchemaOutput,
    options: LoadSchemaOptions | undefined,
    value: GraphQLSchema | DocumentNode | string,
  ): void {
    if (!this.config.enabled) {
      return;
    }

    const key = generateCacheKey(pointer, format, options);
    const fileStates = recordFileStates(pointer);

    // Create entry with approximate size (1 for the entry itself)
    const entry: CacheEntry = {
      value,
      format,
      pointer,
      optionsHash: hashOptions(options),
      fileStates,
      accessTime: Date.now(),
      size: 1,
    };

    // Evict LRU entries if at capacity
    while (this.cache.size >= this.config.maxSize) {
      const lruKey = this.accessOrder.shift();
      if (lruKey) {
        this.cache.delete(lruKey);
      }
    }

    this.cache.set(key, entry);
    this.updateAccessOrder(key);
  }

  /**
   * Invalidates a specific cache entry by pointer and optional format.
   * If format is not specified, all entries for the pointer are invalidated.
   */
  invalidate(pointer?: Pointer, format?: SchemaOutput): void {
    if (!pointer) {
      this.clear();
      return;
    }

    const normalizedPointer = normalizePointer(pointer);

    const keysToDelete: string[] = [];

    for (const [key, entry] of this.cache.entries()) {
      const entryPointerNormalized = normalizePointer(entry.pointer);

      // Check if pointer matches
      const pointerMatches = entryPointerNormalized === normalizedPointer;

      // Check if format matches (if specified)
      const formatMatches = !format || entry.format === format;

      if (pointerMatches && formatMatches) {
        keysToDelete.push(key);
      }
    }

    for (const key of keysToDelete) {
      this.cache.delete(key);
      this.removeFromAccessOrder(key);
    }
  }

  /**
   * Clears all cached entries and resets statistics.
   */
  clear(): void {
    this.cache.clear();
    this.accessOrder = [];
  }

  /**
   * Resets only the statistics counters.
   */
  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * Updates access order when an entry is accessed.
   */
  private updateAccessOrder(key: string): void {
    const index = this.accessOrder.indexOf(key);
    if (index !== -1) {
      this.accessOrder.splice(index, 1);
    }
    this.accessOrder.push(key);
  }

  /**
   * Removes a key from the access order tracking.
   */
  private removeFromAccessOrder(key: string): void {
    const index = this.accessOrder.indexOf(key);
    if (index !== -1) {
      this.accessOrder.splice(index, 1);
    }
  }
}

/**
 * Helper function to create a cache key for external use.
 */
export function createSchemaCacheKey(
  pointer: Pointer,
  format: SchemaOutput,
  options?: LoadSchemaOptions,
): string {
  return generateCacheKey(pointer, format, options);
}

/**
 * Type guard to check if a value is a cacheable schema output
 */
export function isCacheableSchemaOutput(
  value: GraphQLSchema | DocumentNode | string,
): value is GraphQLSchema | DocumentNode {
  return value !== null && typeof value !== 'string';
}
