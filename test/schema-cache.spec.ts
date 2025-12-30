import path from 'node:path';
import { buildSchema } from 'graphql';
import { TempDir } from './utils/temp-dir';
import { GraphQLProjectConfig } from '../src/project-config';
import { GraphQLExtensionsRegistry } from '../src/extension';
import { LoadersRegistry } from '../src/loaders';
import { SchemaCache } from '../src/schema-cache';
import { LoadSchemaOptions } from '@graphql-tools/load';

const temp = new TempDir();

beforeEach(() => {
  temp.clean();
});

afterAll(() => {
  temp.deleteTempDir();
});

describe('SchemaCache', () => {
  const testSDL = /* GraphQL */ `
    type Query {
      foo: String
    }
  `;

  test('should create cache with default configuration', () => {
    const cache = new SchemaCache();
    expect(cache.isEnabled()).toBe(false);
    expect(cache.getStats().entries).toBe(0);
  });

  test('should enable cache with config', () => {
    const cache = new SchemaCache({ enabled: true });
    expect(cache.isEnabled()).toBe(true);
    expect(cache.getConfig().maxSize).toBe(10);
  });

  test('should configure cache at runtime', () => {
    const cache = new SchemaCache();
    cache.configure({ enabled: true, maxSize: 20 });
    expect(cache.isEnabled()).toBe(true);
    expect(cache.getConfig().maxSize).toBe(20);
  });

  test('should return undefined when cache is disabled', () => {
    const cache = new SchemaCache({ enabled: false });
    const result = cache.get('./schema.graphql', 'GraphQLSchema');
    expect(result).toBeUndefined();
  });

  test('should store and retrieve cached schema', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);

    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    const result = cache.get('./schema.graphql', 'GraphQLSchema');

    expect(result).toBe(schema);
    expect(cache.getStats().hits).toBe(1);
    expect(cache.getStats().misses).toBe(0);
    expect(cache.getStats().entries).toBe(1);
  });

  test('should track cache misses', () => {
    const cache = new SchemaCache({ enabled: true });
    cache.get('./nonexistent.graphql', 'GraphQLSchema');

    expect(cache.getStats().misses).toBe(1);
    expect(cache.getStats().hits).toBe(0);
  });

  test('should support different output formats', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);
    const sdl = `type Query { foo: String }`;

    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    cache.set('./schema.graphql', 'string', undefined, sdl);

    const schemaResult = cache.get('./schema.graphql', 'GraphQLSchema');
    const sdlResult = cache.get('./schema.graphql', 'string');

    expect(schemaResult).toBe(schema);
    expect(sdlResult).toBe(sdl);
    expect(cache.getStats().entries).toBe(2);
  });

  test('should invalidate cache entry', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);

    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    expect(cache.get('./schema.graphql', 'GraphQLSchema')).toBe(schema);

    cache.invalidate('./schema.graphql');
    expect(cache.get('./schema.graphql', 'GraphQLSchema')).toBeUndefined();
    expect(cache.getStats().entries).toBe(0);
  });

  test('should invalidate specific format only', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);
    const sdl = `type Query { foo: String }`;

    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    cache.set('./schema.graphql', 'string', undefined, sdl);

    cache.invalidate('./schema.graphql', 'GraphQLSchema');

    expect(cache.get('./schema.graphql', 'GraphQLSchema')).toBeUndefined();
    expect(cache.get('./schema.graphql', 'string')).toBe(sdl);
    expect(cache.getStats().entries).toBe(1);
  });

  test('should clear all cache entries', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);

    cache.set('./schema1.graphql', 'GraphQLSchema', undefined, schema);
    cache.set('./schema2.graphql', 'GraphQLSchema', undefined, schema);

    expect(cache.getStats().entries).toBe(2);

    cache.clear();

    expect(cache.getStats().entries).toBe(0);
    expect(cache.getStats().hits).toBe(0);
    expect(cache.getStats().misses).toBe(0);
  });

  test('should reset stats only', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);

    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    cache.get('./schema.graphql', 'GraphQLSchema');
    cache.get('./nonexistent.graphql', 'GraphQLSchema');

    cache.resetStats();

    expect(cache.getStats().entries).toBe(1);
    expect(cache.getStats().hits).toBe(0);
    expect(cache.getStats().misses).toBe(0);
  });

  test('should use LRU eviction when cache exceeds max size', () => {
    const cache = new SchemaCache({ enabled: true, maxSize: 2 });
    const schemas: any[] = [];

    for (let i = 0; i < 3; i++) {
      const schema = buildSchema(`type Query { field${i}: String }`);
      schemas.push(schema);
      cache.set(`./schema${i}.graphql`, 'GraphQLSchema', undefined, schema);
    }

    // After adding 3 entries with maxSize 2, the first one should be evicted
    expect(cache.get('./schema0.graphql', 'GraphQLSchema')).toBeUndefined();
    expect(cache.get('./schema1.graphql', 'GraphQLSchema')).toBe(schemas[1]);
    expect(cache.get('./schema2.graphql', 'GraphQLSchema')).toBe(schemas[2]);
  });

  test('should incorporate options in cache key', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);
    const options1 = { assumeValidSDL: true } as LoadSchemaOptions;
    const options2 = { assumeValidSDL: false } as LoadSchemaOptions;

    cache.set('./schema.graphql', 'GraphQLSchema', options1, schema);

    expect(cache.get('./schema.graphql', 'GraphQLSchema', options1)).toBe(schema);
    expect(cache.get('./schema.graphql', 'GraphQLSchema', options2)).toBeUndefined();
    expect(cache.getStats().entries).toBe(1);
  });

  test('should preserve cached entries across multiple format changes', () => {
    const cache = new SchemaCache({ enabled: true });
    const schema = buildSchema(testSDL);

    // Add same pointer with different formats
    cache.set('./schema.graphql', 'GraphQLSchema', undefined, schema);
    cache.set('./schema.graphql', 'DocumentNode', undefined, schema);
    cache.set('./schema.graphql', 'string', undefined, 'type Query { foo: String }');

    expect(cache.getStats().entries).toBe(3);

    // All should be retrievable
    expect(cache.get('./schema.graphql', 'GraphQLSchema')).toBe(schema);
    expect(cache.get('./schema.graphql', 'DocumentNode')).toBe(schema);
    expect(cache.get('./schema.graphql', 'string')).toBe('type Query { foo: String }');
  });

  test('should handle concurrent set operations', () => {
    const cache = new SchemaCache({ enabled: true, maxSize: 2 });
    const schemas: any[] = [];

    // Add schemas rapidly
    for (let i = 0; i < 5; i++) {
      const schema = buildSchema(`type Query { field${i}: String }`);
      schemas.push(schema);
      cache.set(`./schema${i}.graphql`, 'GraphQLSchema', undefined, schema);
    }

    // Should have at most maxSize entries
    expect(cache.getStats().entries).toBeLessThanOrEqual(2);
  });
});

describe('LoadersRegistry with caching', () => {
  const testSDL = /* GraphQL */ `
    type Query {
      foo: String
    }
  `;

  beforeEach(() => {
    temp.clean();
  });

  test('should configure cache on loaders registry', () => {
    const registry = new LoadersRegistry({ cwd: temp.dir });
    registry.configureCache({ enabled: true, maxSize: 15 });

    const config = registry.getCacheConfig();
    expect(config.enabled).toBe(true);
    expect(config.maxSize).toBe(15);
  });

  test('should get cache config', () => {
    const registry = new LoadersRegistry({ cwd: temp.dir });
    registry.configureCache({ enabled: true, maxSize: 20 });

    const config = registry.getCacheConfig();
    expect(config.enabled).toBe(true);
    expect(config.maxSize).toBe(20);
  });

  test('should clear cache', async () => {
    const schemaFile = temp.absolutePath('schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new LoadersRegistry({ cwd: temp.dir });
    registry.configureCache({ enabled: true, maxSize: 10 });

    // Load without cache (first time)
    const stats1 = registry.getCacheStats();
    expect(stats1.entries).toBe(0);

    registry.clearSchemaCache();
    const stats2 = registry.getCacheStats();
    expect(stats2.entries).toBe(0);
  });

  test('should invalidate specific pointer', async () => {
    const schema1File = temp.absolutePath('schema1.graphql');
    const schema2File = temp.absolutePath('schema2.graphql');
    temp.createFile('schema1.graphql', testSDL);
    temp.createFile('schema2.graphql', testSDL);

    const registry = new LoadersRegistry({ cwd: temp.dir });
    registry.configureCache({ enabled: true, maxSize: 10 });

    registry.invalidateSchemaCache(schema1File);
    // No entries yet, but should not throw
    expect(registry.getCacheStats().entries).toBe(0);
  });
});

describe('GraphQLProjectConfig with caching', () => {
  const testSDL = /* GraphQL */ `
    type Query {
      foo: String
    }
  `;

  beforeEach(() => {
    temp.clean();
  });

  test('should expose getSchemaCacheStats method', async () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: { schema: './schema.graphql' },
      extensionsRegistry: registry,
    });

    await config.getSchema();
    const stats = config.getSchemaCacheStats();

    expect(stats).toHaveProperty('hits');
    expect(stats).toHaveProperty('misses');
    expect(stats).toHaveProperty('entries');
  });

  test('should expose clearSchemaCache method', async () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: { schema: './schema.graphql' },
      extensionsRegistry: registry,
    });

    await config.getSchema();
    config.clearSchemaCache();
    const stats = config.getSchemaCacheStats();

    expect(stats.entries).toBe(0);
  });

  test('should expose refreshSchema method', async () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: { schema: './schema.graphql' },
      extensionsRegistry: registry,
    });

    const schema1 = await config.getSchema();

    // Modify the file
    const modifiedSDL = /* GraphQL */ `
      type Query {
        foo: String
        bar: String
      }
    `;
    temp.createFile('schema.graphql', modifiedSDL);

    // Small delay to ensure filesystem updates
    await new Promise((resolve) => setTimeout(resolve, 50));

    const schema2 = await config.refreshSchema();

    expect(schema2).not.toBe(schema1);
    expect(schema2.getQueryType()?.getFields().bar).toBeDefined();
  });

  test('should support cache configuration via extensions', async () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: {
        schema: './schema.graphql',
        extensions: {
          cache: {
            enabled: true,
            maxSize: 15,
          },
        },
      },
      extensionsRegistry: registry,
    });

    await config.getSchema();
    const stats = config.getSchemaCacheStats();

    expect(stats.entries).toBe(1);
  });

  test('should support configureSchemaCache method', () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: { schema: './schema.graphql' },
      extensionsRegistry: registry,
    });

    config.configureSchemaCache({ enabled: true, maxSize: 20 });

    const stats = config.getSchemaCacheStats();
    // Cache was just configured, no entries yet
    expect(stats.entries).toBe(0);
  });

  test('should support clearSchemaCache with pointer', async () => {
    temp.createFile('.graphqlrc', 'schema: ./schema.graphql');
    temp.createFile('schema.graphql', testSDL);

    const registry = new GraphQLExtensionsRegistry({ cwd: temp.dir });
    const config = new GraphQLProjectConfig({
      filepath: path.join(temp.dir, '.graphqlrc'),
      name: 'default',
      config: { schema: './schema.graphql' },
      extensionsRegistry: registry,
    });

    config.configureSchemaCache({ enabled: true });

    const schemaFile = temp.absolutePath('schema.graphql');
    await config.loadSchema(schemaFile);
    await config.loadSchema(schemaFile, 'DocumentNode');
    await config.loadSchema(schemaFile, 'string');

    expect(config.getSchemaCacheStats().entries).toBe(3);

    // Clear only string format for this pointer
    config.clearSchemaCache(schemaFile, 'string');

    expect(config.getSchemaCacheStats().entries).toBe(2);
  });
});

describe('Cache key generation', () => {
  test('should normalize string pointers', () => {
    const cache = new SchemaCache({ enabled: true });

    const key1 = cache.createKey('./schema.graphql', 'GraphQLSchema');
    const key2 = cache.createKey('  ./schema.graphql  ', 'GraphQLSchema');

    expect(key1).toBe(key2);
  });

  test('should normalize array pointers', () => {
    const cache = new SchemaCache({ enabled: true });

    const key1 = cache.createKey(['./a.graphql', './b.graphql'], 'GraphQLSchema');
    const key2 = cache.createKey(['./b.graphql', './a.graphql'], 'GraphQLSchema');

    expect(key1).toBe(key2);
  });

  test('should normalize object pointers', () => {
    const cache = new SchemaCache({ enabled: true });

    const key1 = cache.createKey(
      { './schema.graphql': { headers: { Authorization: 'Bearer token' } } },
      'GraphQLSchema',
    );
    const key2 = cache.createKey(
      { './schema.graphql': { headers: { Authorization: 'Bearer token' } } },
      'GraphQLSchema',
    );

    expect(key1).toBe(key2);
  });

  test('should generate different keys for different formats', () => {
    const cache = new SchemaCache({ enabled: true });

    const key1 = cache.createKey('./schema.graphql', 'GraphQLSchema');
    const key2 = cache.createKey('./schema.graphql', 'DocumentNode');
    const key3 = cache.createKey('./schema.graphql', 'string');

    expect(key1).not.toBe(key2);
    expect(key2).not.toBe(key3);
    expect(key1).not.toBe(key3);
  });

  test('should generate consistent keys for complex object pointers', () => {
    const cache = new SchemaCache({ enabled: true });

    // Both pointers should generate the same key when object keys are sorted
    const pointer1 = {
      './schema.graphql': { headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' } },
    };
    const pointer2 = {
      './schema.graphql': { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' } },
    };

    const key1 = cache.createKey(pointer1, 'GraphQLSchema');
    const key2 = cache.createKey(pointer2, 'GraphQLSchema');

    // Both should produce the same key with alphabetically sorted object keys
    expect(key1).toBe(key2);
    // Verify the key contains the sorted format
    expect(key1).toContain('Authorization');
    expect(key1).toContain('Content-Type');
  });
});
