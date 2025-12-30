import { Source, Loader } from '@graphql-tools/utils';
import {
  loadSchema,
  loadSchemaSync,
  loadTypedefs,
  loadTypedefsSync,
  loadDocuments,
  loadDocumentsSync,
  UnnormalizedTypeDefPointer,
  LoadTypedefsOptions as ToolsLoadTypedefsOptions,
  LoadSchemaOptions as ToolsLoadSchemaOptions,
  OPERATION_KINDS,
} from '@graphql-tools/load';
import { mergeTypeDefs } from '@graphql-tools/merge';
import { GraphQLSchema, DocumentNode, buildASTSchema, print } from 'graphql';
import { MiddlewareFn, useMiddleware } from './helpers/index.js';
import { SchemaCache, SchemaCacheConfig, SchemaCacheStats } from './schema-cache.js';

type Pointer = UnnormalizedTypeDefPointer | UnnormalizedTypeDefPointer[];
type LoadTypedefsOptions = Partial<ToolsLoadTypedefsOptions>;
type LoadSchemaOptions = Partial<ToolsLoadSchemaOptions>;
export type SchemaOutput = 'GraphQLSchema' | 'DocumentNode' | 'string';

/**
 * Internal options for loadSchema that include cache configuration
 */
interface LoadSchemaInternalOptions extends LoadSchemaOptions {
  _cacheOptions?: SchemaCacheConfig;
}

/**
 * Extended LoadersRegistry with schema caching support.
 * Implements LRU cache with automatic invalidation based on file modifications.
 */
export class LoadersRegistry {
  private _loaders = new Set<Loader>();
  private _middlewares: MiddlewareFn<DocumentNode>[] = [];
  private readonly cwd: string;
  private _schemaCache: SchemaCache;

  constructor({ cwd }: { cwd: string }) {
    this.cwd = cwd;
    this._schemaCache = new SchemaCache();
  }

  register(loader: Loader): void {
    this._loaders.add(loader);
  }

  override(loaders: Loader[]): void {
    this._loaders = new Set(loaders);
  }

  use(middleware: MiddlewareFn<DocumentNode>): void {
    this._middlewares.push(middleware);
  }

  /**
   * Configures the schema cache with the provided options.
   * When enabled, schemas are cached and automatically invalidated when source files change.
   */
  configureCache(config: Partial<SchemaCacheConfig>): void {
    this._schemaCache.configure(config);
  }

  /**
   * Gets the current schema cache configuration and statistics.
   */
  getCacheStats(): SchemaCacheStats {
    return this._schemaCache.getStats();
  }

  /**
   * Gets the current cache configuration.
   */
  getCacheConfig(): SchemaCacheConfig {
    return this._schemaCache.getConfig();
  }

  /**
   * Clears all cached schemas.
   */
  clearSchemaCache(): void {
    this._schemaCache.clear();
  }

  /**
   * Invalidates cache entries for a specific pointer and optional format.
   * If format is not specified, all entries for that pointer are invalidated.
   */
  invalidateSchemaCache(pointer?: Pointer, format?: SchemaOutput): void {
    this._schemaCache.invalidate(pointer, format);
  }

  /**
   * Resets cache statistics counters.
   */
  resetCacheStats(): void {
    this._schemaCache.resetStats();
  }

  async loadTypeDefs(pointer: Pointer, options?: LoadTypedefsOptions): Promise<Source[]> {
    return loadTypedefs(pointer, {
      loaders: Array.from(this._loaders),
      cwd: this.cwd,
      ...options,
    });
  }

  loadTypeDefsSync(pointer: Pointer, options?: LoadTypedefsOptions): Source[] {
    return loadTypedefsSync(pointer, this.createOptions(options));
  }

  async loadDocuments(pointer: Pointer, options?: LoadTypedefsOptions): Promise<Source[]> {
    return loadDocuments(pointer, this.createOptions(options));
  }

  loadDocumentsSync(pointer: Pointer, options?: LoadTypedefsOptions): Source[] {
    return loadDocumentsSync(pointer, this.createOptions(options));
  }

  /**
   * Internal method to load schema with caching support.
   * Combines cache lookup with actual loading when cache miss or invalidation.
   */
  private async _loadSchemaWithCache(
    pointer: Pointer,
    out: SchemaOutput,
    options?: LoadSchemaInternalOptions,
  ): Promise<GraphQLSchema | DocumentNode | string> {
    // Try to get from cache first
    const cached = await this._schemaCache.getAsync(pointer, out, options);
    if (cached !== undefined) {
      return cached;
    }

    // Cache miss - load the schema
    const loadSchemaOptions = this.createOptions(options);

    let result: GraphQLSchema | DocumentNode | string;

    if (out === 'GraphQLSchema' && !this._middlewares.length) {
      result = await loadSchema(pointer, loadSchemaOptions);
    } else {
      const schemaDoc = this.transformSchemaSources(
        await loadTypedefs(pointer, {
          filterKinds: OPERATION_KINDS,
          ...loadSchemaOptions,
        }),
      );
      result = this.castSchema(schemaDoc, out);
    }

    // Store in cache
    this._schemaCache.set(pointer, out, options, result);

    return result;
  }

  /**
   * Internal method to load schema synchronously with caching support.
   */
  private _loadSchemaSyncWithCache(
    pointer: Pointer,
    out: SchemaOutput,
    options?: LoadSchemaInternalOptions,
  ): GraphQLSchema | DocumentNode | string {
    // Try to get from cache first
    const cached = this._schemaCache.get(pointer, out, options);
    if (cached !== undefined) {
      return cached;
    }

    // Cache miss - load the schema
    const loadSchemaOptions = this.createOptions(options);

    let result: GraphQLSchema | DocumentNode | string;

    if (out === 'GraphQLSchema' && !this._middlewares.length) {
      result = loadSchemaSync(pointer, loadSchemaOptions);
    } else {
      const schemaDoc = this.transformSchemaSources(
        loadTypedefsSync(pointer, {
          filterKinds: OPERATION_KINDS,
          ...loadSchemaOptions,
        }),
      );
      result = this.castSchema(schemaDoc, out);
    }

    // Store in cache
    this._schemaCache.set(pointer, out, options, result);

    return result;
  }

  async loadSchema(pointer: Pointer): Promise<GraphQLSchema>;
  async loadSchema(pointer: Pointer, out: 'string', options?: LoadSchemaOptions): Promise<GraphQLSchema>;
  async loadSchema(pointer: Pointer, out: 'DocumentNode', options?: LoadSchemaOptions): Promise<DocumentNode>;
  async loadSchema(pointer: Pointer, out: 'GraphQLSchema', options?: LoadSchemaOptions): Promise<GraphQLSchema>;
  async loadSchema(
    pointer: Pointer,
    out?: SchemaOutput,
    options?: LoadSchemaOptions,
  ): Promise<GraphQLSchema | DocumentNode | string> {
    const effectiveOut = out || 'GraphQLSchema';

    // Use cache if enabled
    if (this._schemaCache.isEnabled()) {
      return this._loadSchemaWithCache(pointer, effectiveOut, options as LoadSchemaInternalOptions);
    }

    // Cache disabled - use original logic
    const loadSchemaOptions = this.createOptions(options);

    if (effectiveOut === 'GraphQLSchema' && !this._middlewares.length) {
      return loadSchema(pointer, loadSchemaOptions);
    }

    const schemaDoc = this.transformSchemaSources(
      await loadTypedefs(pointer, {
        filterKinds: OPERATION_KINDS,
        ...loadSchemaOptions,
      }),
    );

    return this.castSchema(schemaDoc, effectiveOut);
  }

  loadSchemaSync(pointer: Pointer): GraphQLSchema;
  loadSchemaSync(pointer: Pointer, out: 'string', options?: LoadSchemaOptions): GraphQLSchema;
  loadSchemaSync(pointer: Pointer, out: 'DocumentNode', options?: LoadSchemaOptions): DocumentNode;
  loadSchemaSync(pointer: Pointer, out: 'GraphQLSchema', options?: LoadSchemaOptions): GraphQLSchema;
  loadSchemaSync(
    pointer: Pointer,
    out?: SchemaOutput,
    options?: LoadSchemaOptions,
  ): GraphQLSchema | DocumentNode | string {
    const effectiveOut = out || 'GraphQLSchema';

    // Use cache if enabled
    if (this._schemaCache.isEnabled()) {
      return this._loadSchemaSyncWithCache(pointer, effectiveOut, options as LoadSchemaInternalOptions);
    }

    // Cache disabled - use original logic
    const loadSchemaOptions = this.createOptions(options);

    if (effectiveOut === 'GraphQLSchema' && !this._middlewares.length) {
      return loadSchemaSync(pointer, loadSchemaOptions);
    }

    const schemaDoc = this.transformSchemaSources(
      loadTypedefsSync(pointer, {
        filterKinds: OPERATION_KINDS,
        ...loadSchemaOptions,
      }),
    );

    return this.castSchema(schemaDoc, effectiveOut);
  }

  private createOptions<T extends object>(options?: T) {
    return {
      loaders: Array.from(this._loaders),
      cwd: this.cwd,
      ...options,
    };
  }

  private transformSchemaSources(sources: Source[]) {
    const documents: DocumentNode[] = sources.map((source) => source.document);
    const document = mergeTypeDefs(documents);

    return useMiddleware(this._middlewares)(document);
  }

  private castSchema(doc: DocumentNode, out: 'string'): string;
  private castSchema(doc: DocumentNode, out: 'DocumentNode'): DocumentNode;
  private castSchema(doc: DocumentNode, out: 'GraphQLSchema'): GraphQLSchema;
  private castSchema(doc: DocumentNode, out: SchemaOutput): string | DocumentNode | GraphQLSchema {
    if (out === 'DocumentNode') {
      return doc;
    }

    if (out === 'GraphQLSchema') {
      return buildASTSchema(doc);
    }

    return print(doc);
  }
}
