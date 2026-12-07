import type { z } from "zod";
import {
  initializeAdminJs,
  initializeAdminJsExpress,
} from "../adminjs/adminjs_adapter";
import type {
  AdminJsAdminInstance,
  AdminJsInstance,
  AdminJsOptions,
} from "../adminjs/adminjs_types";
import { InMemoryAdapter } from "../cache/adapters/in_memory";
import { CacheAdapter } from "../cache/cache_adapter";
import { CacheKeys, UseCacheReturnType } from "../cache/cache_types";
import { DataSource } from "../data_source/data_source";
import type { DataSourceInput } from "../data_source/data_source_types";
import { env } from "../env/env";
import { HysteriaError } from "../errors/hysteria_error";
import { generateOpenApiModelWithMetadata } from "../openapi/openapi";
import { hashString } from "../utils/hash";
import logger, { log } from "../utils/logger";
import { loadPlatform } from "../platform/platform_adapter";
import { getSqlDialect, isTableMissingError } from "../utils/query";
import { AstParser } from "./ast/parser";
import { RawNode } from "./ast/query/node/raw/raw_node";
import {
  jsonInsert as jsonInsertNode,
  jsonRemove as jsonRemoveNode,
  jsonSet as jsonSetNode,
  type JsonPath,
} from "./ast/query/node/json_mutation";
import { ForeignKeyInfoNode } from "./ast/query/node/schema";
import { CheckConstraintInfoNode } from "./ast/query/node/schema/check_constraint_info";
import { IndexInfoNode } from "./ast/query/node/schema/index_info";
import { PrimaryKeyInfoNode } from "./ast/query/node/schema/primary_key_info";
import { TableInfoNode } from "./ast/query/node/schema/table_info";
import { HasTableNode } from "./ast/query/node/schema/has_table";
import { HasColumnNode } from "./ast/query/node/schema/has_column";
import { HasIndexNode } from "./ast/query/node/schema/has_index";
import { HasPrimaryKeyNode } from "./ast/query/node/schema/has_primary_key";
import { HasCheckConstraintNode } from "./ast/query/node/schema/has_check_constraint";
import { GetTablesNode } from "./ast/query/node/schema/get_tables";
import { GetColumnListingNode } from "./ast/query/node/schema/get_column_listing";
import { SchemaBuilder } from "./migrations/schema/schema_builder";
import { SchemaDiff } from "./migrations/schema_diff/schema_diff";
import { normalizeColumnType } from "./migrations/schema_diff/type_normalizer";
import type {
  IntrospectedSchema,
  IntrospectedTable,
} from "./introspection_types";
import type {
  AnyModelConstructor,
  SchemaLookup,
} from "./models/define_model_types";
import { Model } from "./models/model";
import { ModelManager } from "./models/model_manager/model_manager";
import { ModelQueryBuilder } from "./models/model_query_builder/model_query_builder";
import {
  ModelsProxy,
  ModelWithoutRelations,
  RawModelOptions,
} from "./models/model_types";
import { QueryBuilder } from "./query_builder/query_builder";
import { getRawQueryBuilderModel } from "./query_builder/query_builder_utils";
import type {
  TableCheckConstraintInfo,
  TableColumnInfo,
  TableForeignKeyInfo,
  TableIndexInfo,
  TablePrimaryKeyInfo,
  TableSchemaInfo,
} from "./schema_introspection_types";
import { createSqlDriver, createSqlPool } from "./sql_connection_utils";
import type { JsEnvironmentValue } from "../platform/js_environment";
import type {
  ConnectionPolicies,
  GetConnectionReturnType,
  getPoolReturnType,
  MssqlPoolInstance,
  MysqlConnectionInstance,
  PgPoolClientInstance,
  PingResult,
  RawQueryOptions,
  SlaveAlgorithm,
  SlaveContext,
  SqlCloneOptions,
  SqlDataSourceInput,
  SqlDataSourceModel,
  SqlDataSourceType,
  SqliteConnectionInstance,
  SqlPoolType,
  TableFormat,
  UseConnectionInput,
} from "./sql_data_source_types";
import { execSql } from "./sql_runner/sql_runner";
import { RawQueryResponseType } from "./sql_runner/sql_runner_types";
import type { DriverAdapter } from "../drivers/driver_adapter";
import { Transaction } from "./transactions/transaction";
import { TransactionContext } from "./transactions/transaction_context";
import type { QueryObserver, QueryContext } from "./observers/observer";
import { ObserverChain } from "./observers/observer";
import {
  StartTransactionOptions,
  TransactionExecutionOptions,
} from "./transactions/transaction_types";

const SQL_DATA_SOURCE_SYMBOL = Symbol.for("hysteria.orm.SqlDataSource");

/**
 * @description The SqlDataSource class is the main class for interacting with the database, it's used to create connections, execute queries, and manage transactions
 * @example
 * ```ts
 * import {
 *   SqlDataSource,
 *   createSchema,
 * } from "./sql/models/define_model";
 *
 * // Create and connect to a database
 * const sql = new SqlDataSource({
 *   type: "mysql",
 *   host: "localhost",
 *   username: "root",
 *   password: "password",
 *   database: "mydb",
 *   models: createSchema(
 *     { ...models },
 *     { ...relations },
 *   )
 * });
 *
 * await sql.connect();
 *
 * // Now you can use the connection
 * const users = await sql.from("users").many();
 * ```
 */

export class SqlDataSource<
  D extends SqlDataSourceType = SqlDataSourceType,
  T extends Record<string, SqlDataSourceModel> = {},
  C extends CacheKeys = {},
  E extends JsEnvironmentValue = JsEnvironmentValue,
> extends DataSource {
  private readonly [SQL_DATA_SOURCE_SYMBOL] = true;
  private globalTransaction: Transaction | null = null;
  private globalTransactionLock: Promise<void> | null = null;
  private sqlType: D;
  private ownsPool: boolean = false;

  static isSqlDataSource(value: unknown): value is SqlDataSource {
    return (
      typeof value === "object" &&
      value !== null &&
      SQL_DATA_SOURCE_SYMBOL in value &&
      (value as Record<symbol, unknown>)[SQL_DATA_SOURCE_SYMBOL] === true
    );
  }

  /**
   * Raw Model definitions, use `sql.models` to access them as query builders directly
   * @internal
   */
  _models: T;

  /**
   * @description The slaves data sources to use for the sql data source, slaves are automatically used for read operations unless specified otherwise
   */
  slaves: SqlDataSource<D, T, C, E>[];

  /**
   * @description The algorithm to use for selecting the slave for read operations
   * @default "roundRobin" - Distributes requests evenly across all slaves in sequence
   * @option "random" - Randomly selects a slave for each request
   */
  slaveAlgorithm: SlaveAlgorithm;

  /**
   * @description The current index for round-robin slave selection
   * @private
   */
  private roundRobinIndex: number = 0;

  /**
   * @description The pool of connections for the database
   */
  declare sqlPool: SqlPoolType | null;

  /**
   * @description Only used in transaction context to specify the connection, not meant to be used directly
   * @private
   */
  sqlConnection: GetConnectionReturnType<D> | null = null;

  /**
   * @description Connection reserved for an advisory lock. `pg_try_advisory_lock`
   * is session-scoped, so acquire and release must run on one backend; the pool
   * may otherwise serve them on different sessions and the lock leaks.
   * @private
   */
  private lockConnection: GetConnectionReturnType<D> | null = null;

  /**
   * @description Lock key -> numeric id, so releaseLock unlocks the id that
   * acquireLock actually locked.
   * @private
   */
  private lockKeyToId: Map<string, number> = new Map();

  /**
   * @description The resolved execution driver for this instance (npm driver
   * under node, native bun under bun unless overridden via `driver`/`jsEnvironment`)
   * @internal
   */
  driverAdapter: DriverAdapter<D> | null = null;

  /**
   * @description Options provided in the sql data source initialization
   */
  inputDetails: SqlDataSourceInput<D, T, C, E>;

  /**
   * @description Per-construction UUID. May be shared with clones produced by
   * clone() (legacy behavior, preserved for backward compatibility).
   * For ALS scope checks, use logicalSourceId.
   */
  id: string = loadPlatform().crypto.randomUUID();

  /**
   * Shared across all clones of the same logical data source.
   * Used by the ALS transaction guard to verify that a propagated
   * transaction belongs to the same logical source as the calling
   * instance (not necessarily the same instance).
   */
  logicalSourceId: string = loadPlatform().crypto.randomUUID();

  /**
   * @description Whether AsyncLocalStorage (CLS) transaction auto-propagation is enabled.
   */
  private readonly clsEnabled: boolean;

  /**
   * @description Whether AsyncLocalStorage (CLS) transaction auto-propagation is enabled.
   */
  get isClsEnabled(): boolean {
    return this.clsEnabled;
  }

  /**
   * @description Adapter for `useCache`, uses an in memory strategy by default
   */
  cacheAdapter: CacheAdapter = new InMemoryAdapter();

  /**
   * @description Maps global keys to specific handlers for cache handling
   */
  cacheKeys: C;

  /**
   * @description Migration configuration for the sql data source
   */
  migrationConfig: {
    path: string;
    tsconfig?: string;
    lock: boolean | import("./sql_data_source_types").MigrationLockConfig;
    transactional: boolean;
    lockTimeout?: number;
  } = {
    path: env.MIGRATION_PATH || "database/migrations",
    lock: true,
    transactional: true,
    lockTimeout: 30000,
  };

  /**
   * @description Seeder configuration for the sql data source
   */
  seederConfig: {
    path: string;
    tsconfig?: string;
  } = {
    path: "database/seeders",
  };

  /**
   * Optional observer chain for query middleware. See src/sql/observers for details.
   */
  observerChain?: ObserverChain;

  /**
   * @description AdminJS configuration options
   */
  private adminJsOptions?: AdminJsOptions;

  /**
   * @description Cached AdminJS instance
   */
  private adminJsInstance?: AdminJsInstance;

  /**
   * @description Optional zod instance for schema generation
   */
  zodEngine: typeof z | null = null;

  /**
   * @description Callback to handle slave server failures
   */
  private onSlaveServerFailure?: (
    error: Error,
    context: SlaveContext,
  ) => void | Promise<void>;

  private lazyLoad: boolean = false;
  private connecting: Promise<void> | null = null;

  /**
   * @description Clones made from this instance. Used to notice a manual
   * transaction that is still holding one of their connections, so cache writes
   * raised on the original can be recognised as happening inside a transaction.
   */
  private cloneRegistry = new Set<SqlDataSource<D, T, C, E>>();

  /**
   * @description Set on a clone to the instance it came from, so it can take itself
   * out of that instance's clone registry when it disconnects. Clones are short-lived
   * and a registry that only pruned itself on cache use would retain every clone a
   * caller that never caches had ever made.
   */
  private clonedFrom: SqlDataSource<D, T, C, E> | null = null;

  /**
   * @description Returns the configured slave failure callback
   */
  getOnSlaveServerFailure() {
    return this.onSlaveServerFailure;
  }

  /**
   * @description Add a single observer to the query middleware chain.
   * Can be called multiple times to add multiple observers.
   * @param observer A QueryObserver with onBeforeQuery, onAfterQuery, and/or onQueryError handlers
   * @example
   * ```ts
   * sql.addObserver({
   *   onBeforeQuery: (ctx) => console.log("Before:", ctx.sql),
   *   onAfterQuery: (ctx) => console.log("After:", ctx.sql),
   *   onQueryError: (ctx) => console.log("Error:", ctx.sql)
   * });
   * ```
   */
  addObserver(observer: QueryObserver): this {
    if (!this.observerChain) {
      this.observerChain = new ObserverChain([]);
    }
    this.observerChain!.add(observer);
    return this;
  }

  // ============================================
  // Constructor
  // ============================================

  /**
   * @description Creates a new SqlDataSource instance. Call `.connect()` to establish the connection.
   * @param input Configuration options for the database connection. If not provided, uses env variables.
   * @example
   * ```ts
   * // With explicit config
   * const sql = new SqlDataSource({
   *   type: "mysql",
   *   host: "localhost",
   *   username: "root",
   *   password: "password",
   *   database: "mydb",
   *   models: { User, Post }
   * });
   * await sql.connect();
   *
   * // Using env variables
   * const sql = new SqlDataSource();
   * await sql.connect();
   * ```
   */
  constructor(input?: SqlDataSourceInput<D, T, C, E>) {
    // `driver` may hold a factory, which the base input type does not admit.
    super(input as unknown as DataSourceInput);
    this.sqlType = (input?.type || this.type) as D;

    // Cast input to access connection properties that come from mapped types
    const inputAny = input as Record<string, any> | undefined;

    // Create inputDetails by merging input with base class values (from env vars)
    // This ensures connection details are available even if only partially provided
    this.inputDetails = {
      ...input,
      type: this.sqlType,
      host: inputAny?.host ?? this.host,
      port: inputAny?.port ?? this.port,
      username: inputAny?.username ?? this.username,
      password: inputAny?.password ?? this.password,
      database: inputAny?.database ?? this.database,
      driverOptions: inputAny?.driverOptions ?? env.DB_DRIVER_OPTIONS,
      logs: inputAny?.logs ?? this.logs,
    } as unknown as SqlDataSourceInput<D, T, C, E>;

    // Set connection policies with defaults
    this.inputDetails.connectionPolicies = input?.connectionPolicies || {
      retry: {
        maxRetries: 0,
        delay: 0,
      },
    };

    // Set query format options with defaults
    this.inputDetails.queryFormatOptions = input?.queryFormatOptions || {
      language: getSqlDialect(this.sqlType),
      keywordCase: "lower",
      dataTypeCase: "lower",
      functionCase: "lower",
    };

    // Set cache configuration
    this.cacheKeys = (input?.cacheStrategy?.keys ?? {}) as C;
    this.cacheAdapter = input?.cacheStrategy?.cacheAdapter ?? this.cacheAdapter;

    // Set AdminJS options
    this.adminJsOptions = input?.adminJs;

    // Set migrations configuration
    if (input?.migrations) {
      this.migrationConfig = {
        path: input.migrations.path || this.migrationConfig.path,
        tsconfig: input.migrations.tsconfig,
        lock: input.migrations.lock ?? this.migrationConfig.lock,
        transactional:
          "transactional" in input.migrations
            ? ((input.migrations as { transactional?: boolean })
                .transactional ?? this.migrationConfig.transactional)
            : this.migrationConfig.transactional,
      };
    }

    // Set seeders configuration
    if (input?.seeders) {
      this.seederConfig = {
        path: input.seeders.path || this.seederConfig.path,
        tsconfig: input.seeders.tsconfig,
      };
    }

    // Set models configured on the sql data source instance
    this._models = (input?.models || {}) as T;

    // Set slaves configured on the sql data source instance
    this.slaves = (input?.replication?.slaves || []).map(
      (slave) => new SqlDataSource(slave as SqlDataSourceInput<D, T, C, E>),
    );

    // Set slave algorithm
    this.slaveAlgorithm = input?.replication?.slaveAlgorithm || "roundRobin";

    // Set slave failure callback
    this.onSlaveServerFailure = input?.replication?.onSlaveServerFailure;
    this.lazyLoad = input?.lazyLoad ?? false;
    this.clsEnabled = input?.clsEnabled ?? true;
  }

  // ============================================
  // Static Methods
  // ============================================

  /**
   * @description Creates a temporary connection that is automatically closed after the callback is executed
   * @example
   * ```ts
   * await SqlDataSource.useConnection({
   *   type: "mysql",
   *   ...connectionData
   * }, async (sql) => {
   *   const users = await sql.from(User).many();
   * });
   * // Connection is automatically closed here
   * ```
   */
  static async useConnection<
    U extends SqlDataSourceType,
    M extends Record<string, SqlDataSourceModel> = {},
    K extends CacheKeys = {},
  >(
    connectionDetails: UseConnectionInput<U, M, K>,
    cb: (sqlDataSource: SqlDataSource<U, M, K>) => Promise<void>,
  ): Promise<void> {
    const sqlDataSource = new SqlDataSource(
      connectionDetails as SqlDataSourceInput<U, M, K, JsEnvironmentValue>,
    );
    await sqlDataSource.connect();

    try {
      await cb(sqlDataSource);
      if (sqlDataSource.isConnected) {
        await sqlDataSource.disconnect();
      }
    } catch (error) {
      if (sqlDataSource.isConnected) {
        await sqlDataSource.disconnect();
      }
      throw error;
    }
  }

  // ============================================
  // Connect Method
  // ============================================

  /**
   * @description Establishes the database connection pool and connects to slaves if configured
   * @throws {HysteriaError} If this instance is already connected
   * @example
   * ```ts
   * const sql = new SqlDataSource({ type: "mysql", ... });
   * await sql.connect();
   * ```
   */
  async connect(): Promise<void> {
    if (this.isConnected || this.connecting) {
      // The second case matters: a connect already in flight would otherwise let a second
      // pool be built, and the assignment below would drop the first with its sockets
      // still open. Rejecting matches what a second connect() already does.
      throw new HysteriaError(
        "SqlDataSource::connect",
        "CONNECTION_ALREADY_ESTABLISHED",
      );
    }

    this.connecting = this.openConnection().finally(() => {
      this.connecting = null;
    });

    await this.connecting;
  }

  /**
   * @description Builds the pool. Shared by `connect()` and `ensureConnected()` so both
   * go through the same in-flight promise rather than racing each other.
   */
  private async openConnection(): Promise<void> {
    // F001 fix: wrap pool creation so any rejection (master or slave)
    // explicitly nulls out `sqlPool`/`ownsPool` on this instance and on
    // every slave that was partially set. Without this, a slave
    // `createSqlPool` failure after the master succeeded leaves the
    // master pool in place, `isConnected === true`, and `ensureConnected`
    // is unable to retry.
    try {
      // Create the connection pool
      this.driverAdapter = await createSqlDriver<D>(
        this.sqlType,
        this.inputDetails,
      );
      this.sqlPool = this.driverAdapter.pool ?? null;
      this.ownsPool = true;

      // Connect to the slaves if any are configured
      if (this.slaves.length) {
        await Promise.all(
          this.slaves.map(async (slave) => {
            slave.driverAdapter = await createSqlDriver<D>(
              slave.sqlType,
              slave.inputDetails,
            );
            slave.sqlPool = slave.driverAdapter.pool ?? null;
            slave.ownsPool = true;
          }),
        );
      }
    } catch (err) {
      // Cleanup partial state so a future connect()/ensureConnected()
      // call can retry from a clean slate. We null the fields explicitly
      // even though `await createSqlPool` throws before the master
      // assignment in the single-pool case, because:
      //   1. The slave `Promise.all` failure path lands here AFTER the
      //      master pool was already set — that was the F001 bug.
      //   2. Defense-in-depth: any future synchronous assignment that
      //      runs before the await must not leave a stale reference.
      this.sqlPool = null;
      this.ownsPool = false;
      // A pool that was actually built holds open sockets, and the garbage collector does
      // not close sockets, so hand them back before dropping the references. Bounded,
      // because a pool caught mid-construction can hang on close and this is already a
      // failure path.
      await this.closePoolOnFailure();
      for (const slave of this.slaves) {
        if (slave.ownsPool) {
          await slave.closePoolOnFailure();
        }
      }
      for (const slave of this.slaves) {
        if (slave.ownsPool) {
          slave.sqlPool = null;
          slave.ownsPool = false;
        }
      }
      throw err;
    }
  }

  /**
   * @description Closes this instance's pool if there is one, without letting a hang or a
   * driver error mask the failure that is already in flight.
   */
  private async closePoolOnFailure(): Promise<void> {
    const adapter = this.driverAdapter;
    if (!adapter) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        adapter.closePool(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2000);
          timer.unref?.();
        }),
      ]);
    } catch (err: any) {
      logger.warn(
        `SqlDataSource::openConnection - closing a partially built pool failed: ${err?.message ?? err}`,
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  // ============================================
  // Instance Methods
  // ============================================

  /**
   * @description Returns true if the connection is established
   */
  get isConnected(): boolean {
    return !!this.sqlPool || !!this.sqlConnection;
  }

  /**
   * @description Ensures the connection is established. If lazyLoad is true and not connected, connects automatically.
   */
  async ensureConnected(): Promise<void> {
    if (this.isConnected) {
      return;
    }

    if (!this.lazyLoad) {
      throw new HysteriaError(
        "SqlDataSource::ensureConnected",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }

    if (!this.connecting) {
      this.connecting = this.openConnection().finally(() => {
        this.connecting = null;
      });
    }

    await this.connecting;
  }

  /**
   * @description Returns true if this instance is in a global transaction
   */
  get isInGlobalTransaction(): boolean {
    return !!this.globalTransaction;
  }

  /**
   * @description Returns the models configured on this SqlDataSource instance
   * as query builders — accessing `sql.models.users` is equivalent to
   * calling `sql.from(User)` and returns a fresh ModelQueryBuilder.
   */
  get models(): ModelsProxy<T, D> {
    const self = this;
    return new Proxy(this._models, {
      get(target, key) {
        if (typeof key === "string" && key in target) {
          return self.from(target[key as keyof T] as AnyModelConstructor);
        }
        return;
      },
    }) as any;
  }

  /**
   * @description Selects a slave from the pool using the configured algorithm
   * @description Returns null for a data source holding a pinned connection, such
   * as a transaction clone, which has to read through that connection.
   * @returns A slave SqlDataSource instance or null if no slaves are available
   */
  getSlave(): SqlDataSource<D, T, C, E> | null {
    // A transaction owns one pinned connection, and a replica on its own
    // connection cannot see that transaction's uncommitted writes.
    if (this.sqlConnection || !this.slaves.length) {
      return null;
    }

    if (this.slaveAlgorithm === "random") {
      return this.slaves[Math.floor(Math.random() * this.slaves.length)];
    }

    const slave = this.slaves[this.roundRobinIndex % this.slaves.length];
    this.roundRobinIndex = (this.roundRobinIndex + 1) % this.slaves.length;
    return slave;
  }

  /**
   * @description Returns the SqlDataSource that should execute the next query,
   * respecting (in order): explicit global transaction, ALS transaction, then self.
   */
  getTransactionBoundSqlDataSource(): SqlDataSource | null {
    if (this.globalTransaction?.isActive) {
      return this.globalTransaction.sql as SqlDataSource;
    }

    if (this.clsEnabled) {
      const alsTrx = TransactionContext.getTransaction();
      if (
        alsTrx?.isActive &&
        (alsTrx.sql as SqlDataSource).logicalSourceId === this.logicalSourceId
      ) {
        return alsTrx.sql as SqlDataSource;
      }
    }

    return null;
  }

  /**
   * @description True while this instance has a transaction in flight: the ALS or
   * global transaction bound to it, or a manual transaction still holding a
   * connection on one of its clones.
   */
  private hasOpenTransaction(): boolean {
    if (this.getTransactionBoundSqlDataSource()) {
      return true;
    }

    for (const clone of this.cloneRegistry) {
      if (clone.sqlConnection) {
        return true;
      }
    }

    return false;
  }

  /**
   * @description Uses the cache adapter to get a value from the cache
   * @description A miss inside a transaction is not written back: the value was
   * computed from that transaction's view of the data, which may include rows it
   * has not committed, so it does not belong in a cache shared with everyone else.
   * Reads still hit the cache, so a value cached before the transaction is served.
   * @param key The key to get the value from
   * @param args The arguments to pass to the key handler
   */
  async useCache<K extends keyof C>(
    key: K,
    ...args: Parameters<C[K]>
  ): Promise<UseCacheReturnType<C, K>>;
  /**
   * @description Uses the cache adapter to get a value from the cache
   * @param key The key to get the value from
   * @param ttl The time to live for the value in milliseconds
   * @param args The arguments to pass to the key handler
   */
  async useCache<K extends keyof C>(
    key: K,
    ttl: number,
    ...args: Parameters<C[K]>
  ): Promise<UseCacheReturnType<C, K>>;
  async useCache<K extends keyof C>(
    key: K,
    ttlOrFirstArg?: number | any,
    ...restArgs: any[]
  ): Promise<UseCacheReturnType<C, K>> {
    if (!this.cacheAdapter) {
      throw new HysteriaError(
        "SqlDataSource::useCache",
        "CACHE_ADAPTER_NOT_CONFIGURED",
      );
    }

    const mappedKeyHandler = this.cacheKeys[key];
    if (!mappedKeyHandler) {
      throw new HysteriaError(
        "SqlDataSource::useCache",
        `KEY_${key as string}_HAS_NO_HANDLER_IN_CACHE_KEYS_CONFIG`,
      );
    }

    const handlerArgsCount = (mappedKeyHandler as Function).length;
    const isTTLProvided =
      typeof ttlOrFirstArg === "number" && handlerArgsCount === restArgs.length;

    let ttl: number | undefined;
    let args: any[] = [];

    if (isTTLProvided) {
      ttl = ttlOrFirstArg;
      args = restArgs;
    } else {
      ttl = undefined;
      args =
        ttlOrFirstArg !== undefined ? [ttlOrFirstArg, ...restArgs] : restArgs;
    }

    const hashedArgs = hashString(JSON.stringify(args));
    const cachedKey = hashedArgs
      ? `${key as string}:${hashedArgs}`
      : (key as string);

    const cachedValue = await this.cacheAdapter.get<unknown>(cachedKey);
    if (cachedValue !== undefined) {
      return cachedValue as UseCacheReturnType<C, K>;
    }

    const retrievedValue = await (mappedKeyHandler as Function)(...args);
    if (!this.hasOpenTransaction()) {
      await this.cacheAdapter.set(cachedKey, retrievedValue, ttl);
    }
    return retrievedValue;
  }

  /**
   * @description Invalidates a value from the cache
   * @param key The key to invalidate the value from
   * @param args The arguments to pass to the key handler (required if the handler expects arguments)
   */
  async invalidCache<K extends keyof C>(
    key: K,
    ...args: Parameters<C[K]>
  ): Promise<void>;
  async invalidCache<K extends keyof C>(key: K): Promise<void>;
  async invalidCache<K extends keyof C>(key: K, ...args: any[]): Promise<void> {
    if (!this.cacheAdapter) {
      throw new HysteriaError(
        "SqlDataSource::invalidCache",
        "CACHE_ADAPTER_NOT_CONFIGURED",
      );
    }

    const mappedKeyHandler = this.cacheKeys[key];
    if (!mappedKeyHandler) {
      throw new HysteriaError(
        "SqlDataSource::invalidCache",
        `KEY_${key as string}_HAS_NO_HANDLER_IN_CACHE_KEYS_CONFIG`,
      );
    }

    const handlerArgsCount = (mappedKeyHandler as Function).length;

    if (handlerArgsCount > 0 && args.length === 0) {
      const cachedKey = key as string;
      await this.cacheAdapter.invalidate(cachedKey);
      return;
    }

    const hashedArgs = hashString(JSON.stringify(args));
    const cachedKey = hashedArgs
      ? `${key as string}:${hashedArgs}`
      : (key as string);

    await this.cacheAdapter.invalidate(cachedKey);
  }

  /**
   * @description Invalidates all values from the cache starting with the given key
   * @param key The key to invalidate the values from
   */
  async invalidateAllCache(key: string): Promise<void> {
    if (!this.cacheAdapter) {
      throw new HysteriaError(
        "SqlDataSource::invalidateAllCache",
        "CACHE_ADAPTER_NOT_CONFIGURED",
      );
    }

    await this.cacheAdapter.invalidateAll(key);
  }

  /**
   * @description Clones the SqlDataSource instance
   * @param options.shouldRecreatePool Whether to recreate the pool of connections for the given driver, by default it's false
   * @sqlite ignores the shouldRecreatePool option
   * @returns A new SqlDataSource instance with the same input details
   */
  async clone(options?: SqlCloneOptions): Promise<this> {
    const cloned = new SqlDataSource(this.inputDetails) as this;
    cloned.id = this.id;
    cloned.logicalSourceId = this.logicalSourceId;
    // Shared by reference, not copied: queries inside a transaction run against
    // this clone, and an observer registered on the original must still see them.
    cloned.observerChain = this.observerChain;
    cloned.clonedFrom = this;
    this.cloneRegistry.add(cloned);
    const mustCreateNewPool =
      cloned.sqlType === "sqlite" || !!options?.shouldRecreatePool;

    if (mustCreateNewPool) {
      cloned.driverAdapter = await createSqlDriver<D>(
        cloned.sqlType,
        this.inputDetails,
      );
      cloned.sqlPool = cloned.driverAdapter.pool;
      cloned.ownsPool = true;
    } else {
      cloned.driverAdapter = this.driverAdapter as DriverAdapter<D> | null;
      cloned.sqlPool = this.sqlPool;
      cloned.ownsPool = false;
    }

    return cloned;
  }

  /**
   * @description Returns the type of the database
   */
  getDbType(): D {
    return this.sqlType;
  }

  /**
   * @description Returns a ModelQueryBuilder instance for the given model
   * @description Model-based queries provide type safety, hooks, relations, and serialization
   * @param model The model class to create the query builder from
   * @example
   * ```ts
   * const users = await sql.from(User).select("name").many();
   * // users is typed as User[]
   * ```
   */
  from<M extends AnyModelConstructor>(
    model: M,
  ): ModelQueryBuilder<
    InstanceType<SchemaLookup<T, M>>,
    ModelWithoutRelations<InstanceType<SchemaLookup<T, M>>>,
    {},
    D
  >;

  /**
   * @description Returns a QueryBuilder instance for raw table queries
   * @description Raw table queries return untyped data - use models for type safety
   * @param table The table name to query from
   * @param options Optional configuration for case convention and alias
   * @example
   * ```ts
   * const rows = await sql.from("users").select("name").many();
   * // rows is typed as Record<string, any>[]
   * ```
   */
  from<S extends string>(
    table: TableFormat<S>,
    options?: RawModelOptions,
  ): QueryBuilder<any, Record<string, any>, D>;

  from<M extends AnyModelConstructor, S extends string>(
    modelOrTable: M | TableFormat<S>,
    options?: RawModelOptions,
  ):
    | ModelQueryBuilder<
        InstanceType<SchemaLookup<T, M>>,
        ModelWithoutRelations<InstanceType<SchemaLookup<T, M>>>,
        {},
        D
      >
    | QueryBuilder<any, Record<string, any>, D> {
    const sqlForQueryBuilder = this.getTransactionBoundSqlDataSource() ?? this;

    if (typeof modelOrTable === "string") {
      const qb = new QueryBuilder<any, Record<string, any>, D>(
        getRawQueryBuilderModel(modelOrTable, options),
        sqlForQueryBuilder as SqlDataSource,
      );

      if (options?.alias || options?.only) {
        qb.table(modelOrTable, options.alias);
      }

      if (options?.only) {
        qb.fromOnly();
      }

      return qb;
    }

    return new ModelQueryBuilder(
      modelOrTable as unknown as typeof Model,
      sqlForQueryBuilder as SqlDataSource,
    );
  }

  /**
   * @description Starts a query from a raw SQL fragment, e.g. a table-valued
   * function or a derived table. `?` placeholders are rewritten per dialect.
   */
  fromRaw(
    raw: string,
    bindings: any[] = [],
    options?: RawModelOptions,
  ): QueryBuilder<any, Record<string, any>, D> {
    const sqlForQueryBuilder = this.getTransactionBoundSqlDataSource() ?? this;
    const qb = new QueryBuilder<any, Record<string, any>, D>(
      getRawQueryBuilderModel("", options),
      sqlForQueryBuilder as SqlDataSource,
    );

    return qb.fromRaw(raw, bindings);
  }

  /**
   * @description Returns a SchemaBuilder instance for DDL operations
   * @description The builder will execute queries when awaited or when .execute() is called
   * @description Use .toQuery() or .toString() to get the SQL without executing
   * @example
   * ```ts
   * // Execute on await
   * await sql.schema().createTable("users", (table) => {
   *   table.addColumn("id", "integer", { primaryKey: true });
   * });
   *
   * // Get SQL without executing
   * const sql = sql.schema().createTable("users", (table) => {
   *   table.addColumn("id", "integer", { primaryKey: true });
   * }).toQuery();
   *
   * // Multiple operations
   * const builder = sql.schema();
   * builder.createTable("users", (table) => { ... });
   * builder.createTable("posts", (table) => { ... });
   * await builder; // Executes all
   * ```
   */
  schema(): SchemaBuilder {
    if (!this.isConnected && !this.lazyLoad) {
      throw new HysteriaError(
        "SqlDataSource::schema",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }

    return new SchemaBuilder(this, this.getDbType());
  }

  /**
   * @description Starts a global transaction on the database
   * @description Intended for testing purposes - wraps all operations in a transaction that can be rolled back
   * @description Concurrent calls serialize: the second caller waits for the
   * @description first to settle, then rejects with GLOBAL_TRANSACTION_ALREADY_STARTED
   * @description if a global transaction is still active.
   */
  async startGlobalTransaction(
    options?: StartTransactionOptions,
  ): Promise<Transaction> {
    // F005 fix: serialize concurrent startGlobalTransaction calls. While a
    // previous call is in flight, wait for it. Once it settles, if a global
    // transaction is still active, throw.
    while (this.globalTransactionLock) {
      await this.globalTransactionLock;
    }

    if (this.globalTransaction?.isActive) {
      throw new HysteriaError(
        "SqlDataSource::startGlobalTransaction",
        "GLOBAL_TRANSACTION_ALREADY_STARTED",
      );
    }

    let releaseLock: () => void = () => {};
    this.globalTransactionLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    try {
      const cloned = await this.clone();
      cloned.sqlConnection = await cloned.getConnection();
      this.globalTransaction = new Transaction(cloned, options?.isolationLevel);
      await this.globalTransaction.transaction();
      return this.globalTransaction;
    } catch (error) {
      // The transaction never started. Clear the slot, because
      // `isInGlobalTransaction` reads this field rather than `isActive` and
      // would otherwise report a live transaction.
      this.globalTransaction = null;
      throw error;
    } finally {
      releaseLock();
      this.globalTransactionLock = null;
    }
  }

  /**
   * @description Commits a global transaction on the database
   * @throws {HysteriaError} If the global transaction is not started
   */
  async commitGlobalTransaction(
    options?: TransactionExecutionOptions,
  ): Promise<void> {
    if (!this.globalTransaction) {
      throw new HysteriaError(
        "SqlDataSource::commitGlobalTransaction",
        "GLOBAL_TRANSACTION_NOT_STARTED",
      );
    }

    try {
      await this.globalTransaction.commit({
        throwErrorOnInactiveTransaction:
          options?.throwErrorOnInactiveTransaction,
      });
    } finally {
      this.globalTransaction = null;
    }
  }

  /**
   * @description Rolls back a global transaction on the database
   */
  async rollbackGlobalTransaction(
    options?: TransactionExecutionOptions,
  ): Promise<void> {
    if (!this.globalTransaction) {
      logger.warn(
        "SqlDataSource::rollbackGlobalTransaction - GLOBAL_TRANSACTION_NOT_STARTED",
      );
      return;
    }

    try {
      await this.globalTransaction.rollback({
        throwErrorOnInactiveTransaction:
          options?.throwErrorOnInactiveTransaction,
      });
    } finally {
      this.globalTransaction = null;
    }
  }

  /**
   * @description Starts a transaction on a dedicated connection from the pool
   * @param cb if a callback is provided, it will execute the callback and commit or rollback the transaction based on the callback's success or failure
   * @param options.isolationLevel The isolation level to use for the transaction
   * @sqlite ignores the isolation level
   * @warning A SQLite `:memory:` database is private to its connection, and a
   * transaction runs on its own, so it sees an empty database rather than the
   * tables created on the main connection. Pass `file::memory:?cache=shared`, or
   * use a file database, when transactions need to read that data.
   */
  async transaction(options?: StartTransactionOptions): Promise<Transaction>;
  async transaction<T>(
    cb: (trx: Transaction) => Promise<T>,
    options?: StartTransactionOptions,
  ): Promise<T>;
  async transaction<T>(
    optionsOrCb?: StartTransactionOptions | ((trx: Transaction) => Promise<T>),
    maybeOptions?: StartTransactionOptions,
  ): Promise<Transaction | T> {
    const options =
      typeof optionsOrCb === "function" ? maybeOptions : optionsOrCb;

    // A nested transaction is a savepoint on the outer connection, and the
    // isolation level cannot change there, so the outer level wins. Say so rather
    // than let the caller believe the request took effect.
    const warnNestedIsolationLevel = () => {
      if (options?.isolationLevel) {
        logger.warn(
          `SqlDataSource::transaction - ignoring isolation level "${options.isolationLevel}": a nested transaction is a savepoint on the outer connection, which keeps its own level`,
        );
      }
    };

    // If a global transaction is active, create a nested transaction on the same connection
    if (this.globalTransaction?.isActive) {
      warnNestedIsolationLevel();
      if (typeof optionsOrCb === "function") {
        return this.globalTransaction.nestedTransaction(optionsOrCb);
      }

      return this.globalTransaction.nestedTransaction();
    }

    // Check ALS for an active transaction belonging to this data source
    const alsTrx = this.clsEnabled
      ? TransactionContext.getTransaction()
      : undefined;
    if (
      alsTrx?.isActive &&
      (alsTrx.sql as SqlDataSource).logicalSourceId === this.logicalSourceId
    ) {
      warnNestedIsolationLevel();
      if (typeof optionsOrCb === "function") {
        return alsTrx.nestedTransaction(optionsOrCb);
      }
      return alsTrx.nestedTransaction();
    }

    const cloned = await this.clone();
    cloned.sqlConnection = await cloned.getConnection();
    const sqlTrx = new Transaction(cloned, options?.isolationLevel);
    await sqlTrx.transaction();

    if (typeof optionsOrCb === "function") {
      try {
        const result = this.clsEnabled
          ? await TransactionContext.run(sqlTrx, () => optionsOrCb(sqlTrx))
          : await optionsOrCb(sqlTrx);
        await sqlTrx.commit({
          throwErrorOnInactiveTransaction: false,
        });
        return result;
      } catch (error) {
        try {
          await sqlTrx.rollback({
            throwErrorOnInactiveTransaction: false,
          });
        } catch (rollbackError) {
          // The callback's failure is the one the caller needs. A rollback failure is
          // reported, not surfaced in its place.
          logger.error(
            rollbackError instanceof Error
              ? rollbackError
              : String(rollbackError),
          );
        }
        throw error;
      }
    }

    return sqlTrx;
  }

  /**
   * @description Returns a ModelManager instance for the given model
   */
  getModelManager<M extends Model>(
    model: { new (): M } | typeof Model,
  ): ModelManager<M> {
    if (!this.isConnected && !this.lazyLoad) {
      throw new HysteriaError(
        "SqlDataSource::getModelManager",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }

    const source = this.getTransactionBoundSqlDataSource() ?? this;
    return new ModelManager(model as typeof Model, source);
  }

  /**
   * @description Returns the current raw driver Pool
   * @throws {HysteriaError} If the connection pool is not established
   */
  getPool(): getPoolReturnType<D> {
    if (!this.sqlPool) {
      if (this.lazyLoad) {
        throw new HysteriaError(
          "SqlDataSource::getPool - call ensureConnected() or connect() first when using lazyLoad",
          "CONNECTION_NOT_ESTABLISHED",
        );
      }
      throw new HysteriaError(
        "SqlDataSource::getPool",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }

    return this.sqlPool as getPoolReturnType<D>;
  }

  /**
   * @description Returns a connection from the pool
   * @throws {HysteriaError} If the connection is not established
   */
  async getConnection(): Promise<GetConnectionReturnType<D>> {
    if (this.sqlConnection) {
      return this.sqlConnection as GetConnectionReturnType<D>;
    }

    await this.ensureConnected();

    const adapter = this.driverAdapter;
    if (!adapter) {
      throw new HysteriaError(
        "SqlDataSource::getConnection",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }
    return adapter.reserveConnection() as GetConnectionReturnType<D>;
  }

  /**
   * @description Closes the current connection
   * @description If there is an active global transaction, it will be rolled back
   * @description Also disconnects all slave connections if any are configured
   */
  async disconnect(): Promise<void> {
    this.clonedFrom?.cloneRegistry.delete(this);

    if (!this.isConnected) {
      logger.warn("Connection already closed or not established");
      return;
    }

    if (!this.ownsPool) {
      // F002 fix: defense-in-depth. We borrowed a connection from a shared
      // pool; we must return it before nulling the field, even if the caller
      // never went through Transaction.releaseConnection().
      if (this.sqlConnection) {
        try {
          this.driverAdapter?.releaseConnection(
            this.sqlConnection as GetConnectionReturnType<D>,
          );
        } catch (err: any) {
          logger.warn(
            `SqlDataSource::disconnect - releasing borrowed connection failed: ${err?.message ?? err}`,
          );
        }
      }
      this.sqlConnection = null;
      return;
    }

    try {
      if (this.globalTransaction?.isActive) {
        await this.rollbackGlobalTransaction({
          throwErrorOnInactiveTransaction: false,
        });
      }
    } catch (err: any) {
      logger.warn(
        "SqlDataSource::disconnect - Error while rolling back global transaction",
      );
    }

    // A pinned advisory-lock session keeps the pool from closing cleanly; hand it
    // back before the pool is torn down. The lock itself dies with the session.
    if (this.lockConnection) {
      try {
        this.driverAdapter?.releaseConnection(this.lockConnection as any);
      } catch (err: any) {
        logger.warn(
          `SqlDataSource::disconnect - releasing lock connection failed: ${err?.message ?? err}`,
        );
      }
      this.lockConnection = null;
      this.lockKeyToId.clear();
    }

    // Only the instance the adapter was handed to closes it. A clone inherited the
    // reference and its teardown is internal bookkeeping, not the data source
    // disconnecting, so closing here would kill a client that other data sources,
    // and the original, are still using.
    if (!this.clonedFrom) {
      await this.cacheAdapter?.disconnect?.();
    }

    if (this.slaves.length) {
      await Promise.all(
        this.slaves.map(async (slave) => {
          try {
            await slave.disconnect();
          } catch (err: any) {
            logger.warn(
              `SqlDataSource::disconnect - Error while closing slave connection: ${err.message}`,
            );
          }
        }),
      );
    }

    logger.warn("Closing connection");
    await this.driverAdapter?.closePool();

    this.sqlPool = null;
    this.driverAdapter = null;
    this.sqlConnection = null;
  }

  /**
   * @description Returns the connection details
   */
  getConnectionDetails(): SqlDataSourceInput<D, T, C, E> {
    return {
      type: this.getDbType(),
      host: this.host,
      port: this.port,
      username: this.username,
      password: this.password,
      database: this.database,
      connectionPolicies: this.inputDetails
        .connectionPolicies as ConnectionPolicies,
      queryFormatOptions: this.inputDetails.queryFormatOptions,
      jsEnvironment: this.inputDetails.jsEnvironment,
      driver: this.inputDetails.driver,
    } as unknown as SqlDataSourceInput<D, T, C, E>;
  }

  /**
   * @description Introspects database schema and returns a basic introspection structure.
   * This is a scaffold for dialect-aware introspection to be expanded.
   */
  async introspectSchema(): Promise<IntrospectedSchema[]> {
    const dialect = this.getDbType();

    let sql: string;
    if (dialect === "postgres" || dialect === "cockroachdb") {
      sql = `
        SELECT table_schema AS schema_name, table_name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE'
          AND table_schema NOT IN ('information_schema', 'pg_catalog')
          AND table_schema NOT LIKE 'pg_%'
        ORDER BY table_schema, table_name;
      `;
    } else if (dialect === "mysql" || dialect === "mariadb") {
      sql = `
        SELECT table_schema AS schema_name, table_name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE'
          AND table_schema = DATABASE()
          AND table_schema NOT IN ('information_schema', 'mysql', 'sys', 'performance_schema')
        ORDER BY table_schema, table_name;
      `;
    } else if (dialect === "sqlite") {
      sql = `
        SELECT 'main' AS schema_name, name AS table_name
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name;
      `;
    } else {
      sql = `
        SELECT table_schema AS schema_name, table_name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE'
          AND table_schema NOT IN ('information_schema', 'pg_catalog', 'mysql', 'sys', 'performance_schema')
        ORDER BY table_schema, table_name;
      `;
    }

    try {
      const rawResult = await this.rawQuery(sql);
      const rows = this.extractRowsFromRawResult(rawResult);

      const schema: IntrospectedSchema = { dialect, tables: [] };
      const map: Record<string, IntrospectedTable> = {};

      for (const row of rows) {
        const schemaName = String(
          row.schema_name || row.SCHEMA_NAME || "public",
        );
        const tableName = String(
          row.table_name || row.TABLE_NAME || row.name || "",
        );
        const key = `${schemaName}.${tableName}`;

        if (!map[key] && tableName) {
          map[key] = { name: tableName, columns: [] };
          schema.tables.push(map[key]);
        }
      }

      return [schema];
    } catch (err: any) {
      logger.warn(`Failed to introspect schema: ${err.message}`);
      return [];
    }
  }

  /**
   * @description Syncs the schema of the database with the models metadata
   * @warning This will drop and recreate all the indexes and constraints, use with caution
   * @sqlite Not supported but won't throw an error
   */
  async syncSchema(options?: { transactional: boolean }): Promise<void> {
    options = options || { transactional: false };

    if (this.sqlType === "sqlite") {
      logger.warn("Syncing schema with SQLite is not supported, skipping...");
      return;
    }

    const diff = await SchemaDiff.makeDiff(this);
    const sqlStatements = diff.getSqlStatements();
    if (!sqlStatements.length) {
      logger.info(
        `No new changes detected between database schema and models metadata`,
      );
      return;
    }

    logger.info(
      `Generated ${sqlStatements.length} SQL statements to sync schema`,
    );

    if (!options?.transactional) {
      for (const sql of sqlStatements) {
        await this.rawQuery(sql);
      }

      logger.info(`Synced schema with ${sqlStatements.length} SQL statements`);
      return;
    }

    await this.transaction(async (trx) => {
      for (const sql of sqlStatements) {
        await trx.sql.rawQuery(sql);
      }
    });
    logger.info(`Synced schema with ${sqlStatements.length} SQL statements`);
  }

  /**
   * @description Extracts rows from raw query result based on database type
   * MySQL/MariaDB returns [rows, fields], Postgres returns {rows: []}, others return rows directly
   */
  private extractRowsFromRawResult(rawResult: any): any[] {
    const db = this.getDbType();

    if (db === "mysql" || db === "mariadb") {
      // MySQL2 returns [rows, fields]
      if (Array.isArray(rawResult) && rawResult.length >= 1) {
        const firstElement = rawResult[0];
        // If first element is an array, that's the rows array
        if (Array.isArray(firstElement)) {
          return firstElement;
        }
        // If first element is an object with ResultSetHeader shape (insertId, affectedRows), return empty
        if (
          typeof firstElement === "object" &&
          firstElement !== null &&
          ("insertId" in firstElement || "affectedRows" in firstElement)
        ) {
          return [];
        }
      }
      return rawResult;
    }

    if (db === "postgres" || db === "cockroachdb") {
      // pg returns { rows: [], ... }
      if (rawResult && typeof rawResult === "object" && "rows" in rawResult) {
        return rawResult.rows || [];
      }
      return rawResult;
    }

    // SQLite, MSSQL - return as-is (usually array of rows)
    return Array.isArray(rawResult) ? rawResult : [];
  }

  /**
   * @description Executes a raw query on the database and returns the raw driver result
   */
  async rawQuery<R = RawQueryResponseType<D>>(
    query: string,
    params: any[] = [],
    options?: RawQueryOptions,
  ): Promise<R> {
    await this.ensureConnected();

    const replicationMode = options?.replicationMode || "master";

    if (replicationMode === "slave") {
      return this.executeOnSlave(async (slaveInstance) => {
        return execSql(
          query,
          params,
          slaveInstance,
          this.getDbType(),
          "raw",
        ) as R;
      });
    }

    const source = this.getTransactionBoundSqlDataSource() ?? this;
    return execSql(query, params, source, this.getDbType(), "raw") as R;
  }

  /**
   * @description Adds a raw statement to an operation that will be executed as is
   * @example
   * ```ts
   * await sql.query("users").where("name", sql.rawStatement("LOWER(name)"));
   * await sql.query("users").update({
   *   name: sql.rawStatement("LOWER(name)"),
   * });
   * await sql.query("users").insert({
   *   name: sql.rawStatement("LOWER(name)"),
   * });
   * ```
   */
  rawStatement(value: string) {
    return new RawNode(value);
  }

  /**
   * @description Sets a value at a JSON path, replacing any existing value.
   * Use as an update value: `update({ meta: sql.jsonSet("meta", "$.a", 1) })`.
   */
  jsonSet(column: string, path: JsonPath, value: unknown, alias?: string) {
    return jsonSetNode(column, path, value, alias);
  }

  /**
   * @description Inserts a value at a JSON path only when the path is absent.
   * Use as an update value.
   */
  jsonInsert(column: string, path: JsonPath, value: unknown, alias?: string) {
    return jsonInsertNode(column, path, value, alias);
  }

  /**
   * @description Removes the value at a JSON path. Use as an update value.
   */
  jsonRemove(column: string, path: JsonPath, alias?: string) {
    return jsonRemoveNode(column, path, alias);
  }

  /**
   * @description Retrieves information from the database for the given table
   */
  async getTableSchema(table: string): Promise<TableSchemaInfo> {
    const [columns, indexes, foreignKeys, primaryKey, checkConstraints] =
      await Promise.all([
        this.getTableInfo(table),
        this.getIndexInfo(table),
        this.getForeignKeyInfo(table),
        this.getPrimaryKeyInfo(table),
        this.getCheckConstraintInfo(table),
      ]);

    return { columns, indexes, foreignKeys, primaryKey, checkConstraints };
  }

  /**
   * @description Models provided inside the connection method will always be used for openapi schema generation
   * @experimental
   */
  getModelOpenApiSchema() {
    return generateOpenApiModelWithMetadata(
      Object.values(this._models) as unknown as (new () => Model)[],
    );
  }

  // AdminJS Methods

  /**
   * @description Initializes AdminJS with the configured options
   * @throws {HysteriaError} If AdminJS is not enabled in the configuration
   */
  async initializeAdminJs(): Promise<AdminJsAdminInstance> {
    if (!this.adminJsOptions?.enabled) {
      throw new HysteriaError(
        "SqlDataSource::initializeAdminJs",
        "ADMINJS_NOT_ENABLED",
      );
    }

    if (this.adminJsInstance) {
      return this.adminJsInstance.admin;
    }

    this.adminJsInstance = await initializeAdminJs(this, this.adminJsOptions);
    return this.adminJsInstance?.admin as AdminJsAdminInstance;
  }

  /**
   * @description Initializes AdminJS with Express router
   * @throws {HysteriaError} If AdminJS is not enabled in the configuration
   */
  async initializeAdminJsExpress(): Promise<Required<AdminJsInstance>> {
    if (!this.adminJsOptions?.enabled) {
      throw new HysteriaError(
        "SqlDataSource::initializeAdminJsExpress",
        "ADMINJS_NOT_ENABLED",
      );
    }

    if (this.adminJsInstance?.router) {
      return this.adminJsInstance as Required<AdminJsInstance>;
    }

    this.adminJsInstance = await initializeAdminJsExpress(
      this,
      this.adminJsOptions,
    );
    return this.adminJsInstance as Required<AdminJsInstance>;
  }

  /**
   * @description Returns the AdminJS instance if initialized
   */
  getAdminJs(): AdminJsInstance | undefined {
    return this.adminJsInstance;
  }

  /**
   * @description Returns the AdminJS configuration options
   */
  getAdminJsOptions(): AdminJsOptions | undefined {
    return this.adminJsOptions;
  }

  /**
   * @description Loads the zod engine into the data source
   * @param zod The zod namespace import
   */
  loadZodEngine(zod: typeof z): this {
    this.zodEngine = zod;
    Model.zodEngine = zod;
    return this;
  }

  /**
   * @description Checks if AdminJS is enabled
   */
  isAdminJsEnabled(): boolean {
    return !!this.adminJsOptions?.enabled;
  }

  /**
   * @description Introspects table columns metadata
   */
  async getTableInfo(table: string): Promise<TableColumnInfo[]> {
    const ast = new AstParser(
      {
        table,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new TableInfoNode(table)]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      if (isTableMissingError(this.getDbType(), err)) {
        return [];
      }
      throw err;
    }
    const db = this.getDbType();
    if (db === "sqlite") {
      return rows.map((r: any) => {
        const rawType = String(r.type || "").toLowerCase();
        const dataType = normalizeColumnType(db, rawType);
        const stringStorageTypes = new Set<string>(["text", "varchar", "char"]);
        return {
          name: r.name,
          dataType,
          isNullable: r.notnull === 0,
          defaultValue: r.dflt_value ?? null,
          withTimezone: null,
          stringMode: stringStorageTypes.has(dataType),
        };
      });
    }

    const mappedRows = rows.map((r: any) => {
      const name = String(r.column_name || r.COLUMN_NAME || r.name || "");
      const rawType = String(
        r.data_type || r.DATA_TYPE || r.type || "",
      ).toLowerCase();
      const dataType = normalizeColumnType(db, rawType);
      const rawNullable =
        r.is_nullable !== undefined
          ? r.is_nullable
          : r.IS_NULLABLE !== undefined
            ? r.IS_NULLABLE
            : undefined;
      const isNullable = (() => {
        if (typeof rawNullable === "string") {
          return rawNullable.toLowerCase() !== "no";
        }
        if (typeof rawNullable === "boolean") {
          return rawNullable;
        }
        if (r.notnull !== undefined) {
          return r.notnull === 0;
        }
        return true;
      })();

      const rawDefault =
        r.column_default ??
        r.COLUMN_DEFAULT ??
        r.defaultValue ??
        r.dflt_value ??
        null;
      // MariaDB's information_schema reports the literal string "NULL" for
      // columns that have no default, while MySQL/Postgres/SQL Server all
      // report JavaScript null in that case. Collapse the MariaDB sentinel
      // to null so the diff sees "no default" consistently across dialects.
      const defaultValue =
        db === "mariadb" && rawDefault === "NULL" ? null : rawDefault;
      const length = r.char_length != null ? Number(r.char_length) : null;
      const precision =
        r.numeric_precision != null ? Number(r.numeric_precision) : null;
      const scale = r.numeric_scale != null ? Number(r.numeric_scale) : null;
      const withTimezone =
        r.timezone != null
          ? Boolean(r.timezone)
          : /with time zone/.test(
              String(
                r.column_type || r.udt_name || rawType || "",
              ).toLowerCase(),
            );

      // Parse enum values from MySQL/MariaDB COLUMN_TYPE (e.g., "enum('active','inactive')")
      let enumValues: string[] | null = null;
      const columnType = String(r.column_type || r.COLUMN_TYPE || "");
      const enumMatch = columnType.match(/^enum\((.+)\)$/i);
      if (enumMatch) {
        enumValues = enumMatch[1]
          .split(",")
          .map((v) => v.trim().replace(/^'|'$/g, ""));
      }

      // Parse unsigned/zerofill from column type for MySQL/MariaDB
      const columnTypeLower = columnType.toLowerCase();
      const unsigned = columnTypeLower.includes(" unsigned");
      const zerofill = columnTypeLower.includes(" zerofill");

      // Detect "string-stored" columns: a column whose storage type is a
      // character-based type (text/varchar/char or their variants). This
      // drives the `stringMode` flag used by the diff to detect that the
      // model has switched a datetime/date column to a string-stored variant.
      const stringStorageTypes = new Set<string>([
        "text",
        "tinytext",
        "mediumtext",
        "longtext",
        "varchar",
        "char",
        "nvarchar",
        "nchar",
        "ntext",
        "character varying",
        "character",
      ]);
      const stringMode = stringStorageTypes.has(dataType);

      return {
        name,
        dataType,
        isNullable,
        defaultValue,
        length,
        precision,
        scale,
        withTimezone,
        enumValues,
        unsigned,
        zerofill,
        stringMode,
      };
    });

    // For PG/MSSQL, enums are stored as CHECK constraints, not in column metadata.
    // Enrich columns with enum values extracted from those constraints.
    if (db === "postgres" || db === "mssql") {
      let checkConstraints: { expression: string }[] = [];
      try {
        checkConstraints = await this.getCheckConstraintInfo(table);
      } catch {
        // if check constraints can't be fetched, skip enrichment
      }
      if (checkConstraints.length > 0) {
        for (const col of mappedRows) {
          const escapedName = col.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const matchingCheck = checkConstraints.find((cc) => {
            const expr = cc.expression;
            const reIn = new RegExp(
              `[\\["\\[]?${escapedName}[\\]"\\]]?\\s*\\)\\s*IN\\s*\\(`,
              "i",
            );
            const reAny = new RegExp(
              `[\\("\\[]?${escapedName}[\\)"\\]]?(?:::text)?\\s*=\\s*ANY\\s*\\(`,
              "i",
            );
            return reIn.test(expr) || reAny.test(expr);
          });
          if (matchingCheck) {
            const expr = matchingCheck.expression;
            const mIn = expr.match(/IN\s*\(([^)]+)\)/i);
            if (mIn) {
              col.enumValues = mIn[1]
                .split(",")
                .map((v) => v.trim().replace(/^'|'$/g, ""));
            } else {
              const mArray = expr.match(/ARRAY\[([^\]]+)\]/i);
              if (mArray) {
                col.enumValues = mArray[1].split(",").map((v) =>
                  v
                    .trim()
                    .replace(/::[a-z ]+$/i, "")
                    .replace(/^'|'$/g, ""),
                );
              }
            }
          }
        }
      }
    }

    return mappedRows;
  }

  /**
   * @description Checks if a table exists in the database
   * @param tableName - The name of the table to check
   * @returns Promise<boolean> - true if table exists, false otherwise
   */
  async hasTable(tableName: string): Promise<boolean> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new HasTableNode(tableName)]).sql;
    const db = this.getDbType() as string;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return false;
    }

    // PostgreSQL/CockroachDB returns EXISTS result
    if (db === "postgres" || db === "cockroachdb") {
      return rows.length > 0 && rows[0].exists === true;
    }

    // MySQL/MariaDB/MSSQL return COUNT(*)
    if (db === "mysql" || db === "mariadb" || db === "mssql") {
      return rows.length > 0 && parseInt(rows[0].count) > 0;
    }

    // SQLite returns table name if exists
    if (db === "sqlite") {
      return rows.length > 0;
    }

    return false;
  }

  /**
   * @description Checks if a column exists in a table
   * @param tableName - The name of the table
   * @param columnName - The name of the column to check
   * @returns Promise<boolean> - true if column exists in table, false otherwise
   */
  async hasColumn(tableName: string, columnName: string): Promise<boolean> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new HasColumnNode(tableName, columnName)]).sql;
    const db = this.getDbType() as string;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return false;
    }

    // PostgreSQL/CockroachDB return EXISTS result
    if (db === "postgres" || db === "cockroachdb") {
      return rows.length > 0 && rows[0].exists === true;
    }

    // MySQL/MariaDB/MSSQL return COUNT(*)
    if (db === "mysql" || db === "mariadb" || db === "mssql") {
      return rows.length > 0 && parseInt(rows[0].count) > 0;
    }

    // SQLite - check if column name exists in PRAGMA result
    if (db === "sqlite") {
      return rows.some((row: any) => row.name === columnName);
    }

    return false;
  }

  /**
   * @description Checks if multiple columns exist in a table
   * @param tableName - The name of the table
   * @param columnNames - Array of column names to check
   * @returns Promise<boolean> - true if all columns exist in table, false otherwise
   */
  async hasColumns(
    tableName: string,
    ...columnNames: string[]
  ): Promise<boolean> {
    if (!columnNames.length) return true;

    for (const columnName of columnNames) {
      if (!(await this.hasColumn(tableName, columnName))) {
        return false;
      }
    }
    return true;
  }

  /**
   * @description Checks if an index exists on a table
   * @param tableName - The name of the table
   * @param indexName - The name of the index to check
   * @returns Promise<boolean> - true if index exists on table, false otherwise
   */
  async hasIndex(tableName: string, indexName: string): Promise<boolean> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new HasIndexNode(tableName, indexName)]).sql;
    const db = this.getDbType() as string;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return false;
    }

    // PostgreSQL/CockroachDB return EXISTS result
    if (db === "postgres" || db === "cockroachdb") {
      return rows.length > 0 && rows[0].exists === true;
    }

    // MySQL/MariaDB/MSSQL return COUNT(*)
    if (db === "mysql" || db === "mariadb" || db === "mssql") {
      return rows.length > 0 && parseInt(rows[0].count) > 0;
    }

    // SQLite returns index name if exists
    if (db === "sqlite") {
      return rows.length > 0;
    }

    return false;
  }

  /**
   * @description Checks if a table has a primary key
   * @param tableName - The name of the table
   * @returns Promise<boolean> - true if table has primary key, false otherwise
   */
  async hasPrimaryKey(tableName: string): Promise<boolean> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new HasPrimaryKeyNode(tableName)]).sql;
    const db = this.getDbType() as string;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return false;
    }

    // PostgreSQL/CockroachDB return EXISTS result
    if (db === "postgres" || db === "cockroachdb") {
      return rows.length > 0 && rows[0].exists === true;
    }

    // MySQL/MariaDB/MSSQL return COUNT(*)
    if (db === "mysql" || db === "mariadb" || db === "mssql") {
      return rows.length > 0 && parseInt(rows[0].count) > 0;
    }

    // SQLite - check if any row has pk > 0
    if (db === "sqlite") {
      return rows.some((row: any) => row.pk > 0);
    }

    return false;
  }

  /**
   * @description Checks if a unique constraint exists on a table for given columns
   * @param tableName - The name of the table
   * @param columns - Array of column names (or single string) that form the unique constraint
   * @returns Promise<boolean> - true if unique constraint exists, false otherwise
   */
  async hasUnique(
    tableName: string,
    columns: string[] | string,
  ): Promise<boolean> {
    const cols = Array.isArray(columns) ? columns : [columns];

    try {
      const indexes = await this.getIndexInfo(tableName);
      return indexes.some((idx: any) => {
        // Handle both 'unique' and 'isUnique' variants from different database implementations
        const uniqueValue = idx.unique ?? idx.isUnique ?? idx.Non_unique;
        const isUnique =
          uniqueValue === true ||
          uniqueValue === "true" ||
          uniqueValue === "1" ||
          uniqueValue === 0;
        const idxColumns = Array.isArray(idx.columns)
          ? idx.columns
          : [idx.column_name];
        return (
          isUnique &&
          idxColumns.length === cols.length &&
          idxColumns.every((c: string, i: number) => c === cols[i])
        );
      });
    } catch (error) {
      return false;
    }
  }

  /**
   * @description Checks if a foreign key constraint exists on a table for given columns
   * @param tableName - The name of the table
   * @param columns - Array of column names that form the foreign key
   * @returns Promise<boolean> - true if foreign key exists, false otherwise
   */
  async hasForeignKey(tableName: string, columns: string[]): Promise<boolean> {
    try {
      const foreignKeys = await this.getForeignKeyInfo(tableName);
      const fkColumns = foreignKeys.flatMap(
        (fk: any) => fk.columns || fk.column || [fk.from],
      );
      const hasFk = columns.every((col) => fkColumns.includes(col));
      return hasFk && fkColumns.length >= columns.length;
    } catch (error) {
      return false;
    }
  }

  /**
   * @description Checks if a check constraint exists on a table
   * @param tableName - The name of the table
   * @param constraintName - The name of the check constraint to check
   * @returns Promise<boolean> - true if check constraint exists, false otherwise
   */
  async hasCheckConstraint(
    tableName: string,
    constraintName: string,
  ): Promise<boolean> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([
      new HasCheckConstraintNode(tableName, constraintName),
    ]).sql;
    const db = this.getDbType() as string;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return false;
    }

    // PostgreSQL/CockroachDB/MSSQL return EXISTS or COUNT
    if (db === "postgres" || db === "cockroachdb") {
      return rows.length > 0 && rows[0].exists === true;
    }

    if (db === "mysql" || db === "mariadb" || db === "mssql") {
      return rows.length > 0 && parseInt(rows[0].count) > 0;
    }

    // SQLite - check SQL string
    if (db === "sqlite") {
      if (rows.length > 0 && rows[0].sql) {
        return (
          rows[0].sql.includes("CHECK") && rows[0].sql.includes(constraintName)
        );
      }
      return false;
    }

    return false;
  }

  /**
   * @description Gets all table names in the database
   * @returns Promise<string[]> - Array of table names
   */
  async getTables(): Promise<string[]> {
    const ast = new AstParser(
      {
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new GetTablesNode()]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return [];
    }

    const tableKey = rows[0]?.table_name || "name";
    return rows.map((row: any) => row[tableKey] || row.name);
  }

  /**
   * @description Gets all column names for a table
   * @param tableName - The name of the table
   * @returns Promise<string[]> - Array of column names
   */
  async getColumnListing(tableName: string): Promise<string[]> {
    const ast = new AstParser(
      {
        table: tableName,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new GetColumnListingNode(tableName)]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      return [];
    }

    // Handle different column name formats across databases
    // MySQL/MariaDB/SQLite may use 'name', others use 'column_name'
    return rows.map((row: any) => row.name ?? row.column_name);
  }

  /**
   * @description Introspects table indexes metadata
   */
  async getIndexInfo(table: string): Promise<TableIndexInfo[]> {
    const ast = new AstParser(
      {
        table,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new IndexInfoNode(table)]).sql;
    const db = this.getDbType();
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      if (isTableMissingError(this.getDbType(), err)) {
        return [];
      }
      throw err;
    }
    if (db === "mysql" || db === "mariadb") {
      const map = new Map<
        string,
        { name: string; columns: string[]; isUnique: boolean }
      >();
      for (const r of rows) {
        const key = r.Key_name;
        const isUnique = r.Non_unique === 0;
        const arr = map.get(key) || {
          name: key,
          columns: [] as string[],
          isUnique,
        };
        arr.columns.push(r.Column_name);
        map.set(key, arr);
      }
      return Array.from(map.values());
    }

    if (db === "postgres" || db === "cockroachdb") {
      const map = new Map<
        string,
        { name: string; columns: string[]; isUnique: boolean }
      >();
      for (const r of rows) {
        const key = r.index_name;
        const isUnique = !!r.is_unique;
        const arr = map.get(key) || {
          name: key,
          columns: [] as string[],
          isUnique,
        };
        arr.columns.push(r.column_name);
        map.set(key, arr);
      }
      return Array.from(map.values());
    }

    // sqlite
    const result: TableIndexInfo[] = [];
    for (const r of rows) {
      const name = r.name;
      const isUnique = !!r.unique;
      const colsRawResult = await this.rawQuery(`PRAGMA index_info(${name})`);
      const colsRows: any[] = this.extractRowsFromRawResult(colsRawResult);
      const columns = colsRows.map((cr) => cr.name);
      result.push({ name, columns, isUnique });
    }
    return result;
  }

  /**
   * @description Introspects table foreign keys metadata
   */
  async getForeignKeyInfo(table: string): Promise<TableForeignKeyInfo[]> {
    const ast = new AstParser(
      {
        table,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new ForeignKeyInfoNode(table)]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      if (isTableMissingError(this.getDbType(), err)) {
        return [];
      }
      throw err;
    }

    const db = this.getDbType();
    if (db === "sqlite") {
      const grouped = new Map<number, TableForeignKeyInfo>();
      for (const r of rows) {
        const id = Number(r.id);
        const fk = grouped.get(id) || {
          name: undefined,
          columns: [] as string[],
          referencedTable: String(r.table),
          referencedColumns: [] as string[],
          onDelete: r.on_delete ?? null,
          onUpdate: r.on_update ?? null,
        };

        fk.columns.push(String(r.from));
        fk.referencedColumns.push(String(r.to));
        grouped.set(id, fk);
      }
      return Array.from(grouped.values());
    }

    const map = new Map<string, TableForeignKeyInfo>();
    for (const row of rows) {
      const name = String(row.name || "");
      const key = name || `${row.referenced_table}_${row.column_name}`;
      const fk = map.get(key) || {
        name: name || undefined,
        columns: [] as string[],
        referencedTable: String(row.referenced_table),
        referencedColumns: [] as string[],
        onDelete: row.on_delete ?? null,
        onUpdate: row.on_update ?? null,
      };

      fk.columns.push(String(row.column_name));
      fk.referencedColumns.push(String(row.referenced_column));
      map.set(key, fk);
    }

    return Array.from(map.values());
  }

  /**
   * @description Introspects table primary key from the database
   */
  async getPrimaryKeyInfo(
    table: string,
  ): Promise<TablePrimaryKeyInfo | undefined> {
    const ast = new AstParser(
      {
        table,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new PrimaryKeyInfoNode(table)]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      if (isTableMissingError(this.getDbType(), err)) {
        return undefined;
      }
      throw err;
    }

    if (!rows.length) {
      return undefined;
    }

    const columns = rows.map((row) => String(row.column_name));
    const name = rows[0].name;

    return {
      name: name || undefined,
      columns,
    };
  }

  /**
   * @description Introspects table CHECK constraints from the database
   */
  async getCheckConstraintInfo(
    table: string,
  ): Promise<TableCheckConstraintInfo[]> {
    const ast = new AstParser(
      {
        table,
        databaseCaseConvention: "preserve",
        modelCaseConvention: "preserve",
      } as typeof Model,
      this.getDbType(),
    );

    const sql = ast.parse([new CheckConstraintInfoNode(table)]).sql;
    let rows: any[] = [];
    try {
      const rawResult = await this.rawQuery(sql);
      rows = this.extractRowsFromRawResult(rawResult);
    } catch (err: any) {
      if (isTableMissingError(this.getDbType(), err)) {
        return [];
      }
      throw err;
    }

    // MariaDB auto-generates a column-level `CHECK (json_valid(\`col\`))` for
    // every JSON column; it's not something the model ever declared, so it
    // must not show up as a constraint to drop.
    const isMariadbImplicitJsonCheck = (expression: string) =>
      this.getDbType() === "mariadb" && /^json_valid\(/i.test(expression);

    return rows
      .filter((row) => !isMariadbImplicitJsonCheck(String(row.expression)))
      .map((row) => ({
        name: String(row.name),
        expression: String(row.expression),
      }));
  }

  /**
   * @description Acquires an advisory lock
   * @description Useful for preventing concurrent operations from running simultaneously
   * @param lockKey - The lock identifier (defaults to 'hysteria_lock')
   * @param timeoutMs - Maximum time to wait for lock in milliseconds (postgres/mssql only)
   * @returns true if lock was acquired, false otherwise
   */
  async acquireLock(
    lockKey: string = "hysteria_lock",
    timeoutMs: number = 30000,
  ): Promise<boolean> {
    const dbType = this.getDbType();

    try {
      switch (dbType) {
        case "postgres":
        case "cockroachdb": {
          const lockId = this.hashStringToLockId(lockKey);
          const adapter = this.driverAdapter;
          if (!adapter) {
            return false;
          }

          // pg_try_advisory_lock is session-scoped, so every lock must be taken and
          // released on one backend. Routing these through the pool let a
          // transaction rotate the connection, so the unlock landed on a session
          // holding nothing and the lock leaked. One dedicated session is reserved
          // for all keys of this data source (advisory locks are per-session and
          // stack, so distinct keys coexist on it), and it is released once the
          // last key is unlocked.
          const connection = await this.getLockConnection();
          const rawResult = await adapter.execute(
            `SELECT pg_try_advisory_lock($1) as pg_try_advisory_lock`,
            [lockId],
            { returning: "rows", connection: connection as any },
          );
          const rows = adapter.extract(rawResult, "rows") as any[];
          const lockAcquired = rows?.[0]?.pg_try_advisory_lock;

          // Handle both boolean and string ('t'/'f') responses from different drivers
          if (lockAcquired === true || lockAcquired === "t") {
            this.lockKeyToId.set(lockKey, lockId);
            return true;
          }

          return false;
        }

        case "mysql":
        case "mariadb": {
          const timeoutSeconds = Math.floor(timeoutMs / 1000);
          const result = (await this.rawQuery(
            `SELECT GET_LOCK(?, ?) as lock_result`,
            [lockKey, timeoutSeconds],
          )) as any;
          return result[0]?.[0]?.lock_result === 1;
        }

        case "mssql": {
          const result = (await this.rawQuery(
            `DECLARE @result INT; EXEC @result = sp_getapplock @Resource = @p0, @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = @p1; SELECT @result as lock_result`,
            [lockKey, timeoutMs],
          )) as any;
          const lockResult = result.recordset?.[0]?.lock_result ?? -999;
          return lockResult >= 0;
        }

        case "sqlite":
          logger.info(
            "SQLite uses automatic file-based locking, advisory locks not needed",
          );
          return true;

        default:
          logger.warn(
            `Advisory locks not implemented for database type: ${dbType}`,
          );
          return true;
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      logger.error(
        `Failed to acquire lock: ${err.message || JSON.stringify(error)} (dbType: ${dbType}, lockKey: ${lockKey}). Full error: ${JSON.stringify(error)}`,
      );
      return false;
    }
  }

  /**
   * @description Executes a lightweight health check query
   * @returns Promise resolving to PingResult with ok status, latency in ms, and dialect
   */
  async ping(): Promise<PingResult> {
    const dialect = this.getDbType();
    const start = Date.now();

    try {
      await this.ensureConnected();

      let query: string;
      switch (dialect) {
        case "mysql":
        case "mariadb":
        case "postgres":
        case "cockroachdb":
        case "mssql":
          query = "SELECT 1";
          break;
        case "sqlite":
          query = "PRAGMA integrity_check";
          break;
        default:
          query = "SELECT 1";
      }

      await this.rawQuery(query);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        dialect,
      };
    } catch {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        dialect,
      };
    }
  }

  /**
   * @description Returns true if the database connection is healthy, false on error (never throws)
   */
  async isHealthy(): Promise<boolean> {
    try {
      const result = await this.ping();
      return result.ok;
    } catch {
      return false;
    }
  }

  /**
   * @description Releases an advisory lock
   * @param lockKey - The lock identifier (defaults to 'hysteria_lock')
   * @returns true if lock was released, false otherwise
   */
  async releaseLock(lockKey: string = "hysteria_lock"): Promise<boolean> {
    const dbType = this.getDbType();

    try {
      switch (dbType) {
        case "postgres":
        case "cockroachdb": {
          const lockId = this.lockKeyToId.get(lockKey);
          const connection = this.lockConnection;
          const adapter = this.driverAdapter;
          if (lockId === undefined || !connection || !adapter) {
            return false;
          }

          // Unlock on the session that acquired it.
          const rawResult = await adapter.execute(
            `SELECT pg_advisory_unlock($1) as pg_advisory_unlock`,
            [lockId],
            { returning: "rows", connection: connection as any },
          );
          const rows = adapter.extract(rawResult, "rows") as any[];
          const lockReleased = rows?.[0]?.pg_advisory_unlock;
          const released = lockReleased === true || lockReleased === "t";

          if (released) {
            this.lockKeyToId.delete(lockKey);
            // Nothing left locked: return the dedicated session to the pool so it
            // is not held for the data source's whole lifetime.
            if (this.lockKeyToId.size === 0) {
              adapter.releaseConnection(connection as any);
              this.lockConnection = null;
            }
          }

          return released;
        }

        case "mysql":
        case "mariadb": {
          const result = (await this.rawQuery(
            `SELECT RELEASE_LOCK(?) as release_result`,
            [lockKey],
          )) as any;
          return result[0]?.[0]?.release_result === 1;
        }

        case "mssql": {
          const result = (await this.rawQuery(
            `DECLARE @result INT; EXEC @result = sp_releaseapplock @Resource = @p0, @LockOwner = 'Session'; SELECT @result as release_result`,
            [lockKey],
          )) as any;
          const lockResult = result.recordset?.[0]?.release_result ?? -999;
          return lockResult >= 0;
        }

        case "sqlite":
          return true;

        default:
          logger.warn(
            `Advisory locks not implemented for database type: ${dbType}`,
          );
          return true;
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      logger.error(
        `Failed to release lock: ${err.message || JSON.stringify(error)} (dbType: ${dbType}, lockKey: ${lockKey}). Full error: ${JSON.stringify(error)}`,
      );
      return false;
    }
  }

  // ============================================
  // Private Methods
  // ============================================

  /**
   * @description Returns the dedicated advisory-lock session, reserving it on
   * first use. Advisory locks are session-scoped, so all acquire/release calls
   * must share one backend.
   */
  private async getLockConnection(): Promise<GetConnectionReturnType<D>> {
    if (this.lockConnection) {
      return this.lockConnection;
    }

    const adapter = this.driverAdapter;
    if (!adapter) {
      throw new HysteriaError(
        "SqlDataSource::getLockConnection",
        "CONNECTION_NOT_ESTABLISHED",
      );
    }

    this.lockConnection =
      (await adapter.reserveConnection()) as GetConnectionReturnType<D>;
    return this.lockConnection;
  }

  /**
   * @description Converts a string to a numeric lock ID for databases that require it
   */
  private hashStringToLockId(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash;
    }
    return Math.abs(hash);
  }

  /**
   * @description Executes an operation on a slave, handling failures with the configured callback
   * @param operation The operation to execute on the slave
   * @returns The result of the operation, or falls back to master if slave fails
   */
  private async executeOnSlave<R>(
    operation: (slave: SqlDataSource<D, T, C, E>) => Promise<R>,
  ): Promise<R> {
    const slave = this.getSlave();

    if (!slave) {
      return operation(this);
    }

    try {
      return await operation(slave);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));

      if (this.onSlaveServerFailure) {
        await this.onSlaveServerFailure(err, {
          host: slave.host,
          port: slave.port,
          username: slave.username,
          password: slave.password,
          database: slave.database,
          type: slave.sqlType,
        });

        return operation(this);
      }

      throw err;
    }
  }
}
