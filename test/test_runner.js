import { Command } from "commander";
import { exec, execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import {
  cockroachdbConfig,
  mariadbConfig,
  mssqlConfig,
  mysqlConfig,
  pgConfig,
  sqliteConfig,
} from "./test_environments.js";

const execAsync = promisify(exec);

const ALL_SQL_ENVIRONMENTS = {
  mysql: mysqlConfig,
  sqlite: sqliteConfig,
  mariadb: mariadbConfig,
  postgres: pgConfig,
  cockroachdb: cockroachdbConfig,
  mssql: mssqlConfig,
};

const VALID_DB_TYPES = Object.keys(ALL_SQL_ENVIRONMENTS);

const SQL_TESTS = [
  // schema diff (migration generation)
  "./test/sql/schema_diff/schema_diff_pg_mysql.test.ts",
  "./test/sql/schema_diff/schema_diff_code_gen.test.ts",
  "./test/sql/schema_diff/schema_diff_edge_cases.test.ts",
  "./test/sql/schema_diff/schema_diff.test.ts",
  "./test/sql/uuid_defaults/auto_create_default.test.ts",
  "./test/sql/uuid_defaults/mysql_uuid_default.test.ts",
  "./test/sql/uuid_defaults/sqlite_increment_pk.test.ts",

  // schema introspection
  "./test/sql/schema_introspection/convenience_methods.test.ts",
  "./test/sql/schema_introspection/get_tables.test.ts",
  "./test/sql/schema_introspection/has_column.test.ts",
  "./test/sql/schema_introspection/has_index.test.ts",
  "./test/sql/schema_introspection/has_table.test.ts",

  // select query builder
  "./test/sql/query_builder/select_subquery.test.ts",

  // write operation
  "./test/sql/write_operation/write_operation.test.ts",
  "./test/sql/write_operation/on_conflict_insert.test.ts",

  // connection management
  "./test/sql/connection_management/connection_management.test.ts",
  "./test/sql/pg_type_parser.test.ts",

  // custom driver factories (wraps whichever shipped adapter serves the active dialect)
  "./test/sql/custom_driver_factory.test.ts",

  // schema introspection
  "./test/sql/schema_introspection/convenience_methods.test.ts",
  "./test/sql/schema_introspection/get_tables.test.ts",
  "./test/sql/schema_introspection/has_column.test.ts",
  "./test/sql/schema_introspection/has_index.test.ts",
  "./test/sql/schema_introspection/has_table.test.ts",

  // db pull introspection
  "./test/sql/introspection/pg_introspect.test.ts",
  "./test/sql/introspection/mysql_introspect.test.ts",
  "./test/sql/introspection/sqlite_introspect.test.ts",

  // db pull CLI feature
  "./test/sql/db_pull/type_mapping.test.ts",
  "./test/sql/db_pull/naming.test.ts",
  "./test/sql/db_pull/code_generation.test.ts",
  "./test/sql/db_pull/integration.test.ts",

  // error handling
  "./test/sql/error_handling/error_scenarios.test.ts",

  // security
  "./test/sql/security/sql_injection_prevention.test.ts",

  // locking
  "./test/sql/locking/advisory_locks.test.ts",

  // health checks
  "./test/sql/health/health_check.test.ts",

  // validation
  "./test/sql/validation/builtin_validators.test.ts",

  // model manager
  "./test/sql/model_manager/model_manager.test.ts",

  // cloning
  "./test/sql/cloning/clone_behavior.test.ts",

  // transaction
  "./test/sql/transaction/transaction.test.ts",
  "./test/sql/transaction/transaction_cls.test.ts",
  "./test/sql/transaction/transaction_atomic.test.ts",
  "./test/sql/transaction/transaction_failure_cleanup.test.ts",
  "./test/sql/transaction/transaction_global_reset.test.ts",
  "./test/sql/transaction/transaction_nested_invariant.test.ts",
  "./test/sql/transaction/transaction_logical_source_id.test.ts",

  // connection management (F001/F005 previously ran nowhere)
  "./test/sql/connection_management/connect_failure_cleanup.test.ts",
  "./test/sql/connection_management/global_transaction_concurrency.test.ts",

  // connection/transaction contract suite (I1-I10)
  "./test/sql/connection_and_transaction_invariants.test.ts",

  // locking, view
  "./test/sql/locking/lock_connection_pinning.test.ts",
  "./test/sql/view/view.test.ts",

  // having related
  "./test/sql/bigint_pk/having_related.test.ts",
  "./test/sql/uuid_pk/having_related.test.ts",

  // edge cases
  "./test/sql/edge_cases/query_builder_complex_edge_cases.test.ts",
  "./test/sql/edge_cases/model_serialization_edge_cases.test.ts",
  "./test/sql/edge_cases/computed_columns.test.ts",

  // query builder
  "./test/sql/query_builder/select_tuple.test.ts",
  "./test/sql/query_builder/select_subquery.test.ts",
  "./test/sql/query_builder/sql_func.test.ts",
  "./test/sql/query_builder/sql_func_where.test.ts",
  "./test/sql/query_builder/query_builder.test.ts",
  "./test/sql/query_builder/cursor_precision.test.ts",
  "./test/sql/query_builder/select_expressiveness.test.ts",
  "./test/sql/query_builder/embedded_models.test.ts",
  "./test/sql/query_builder/json_select.test.ts",
  "./test/sql/query_builder/join_edge_cases.test.ts",
  "./test/sql/query_builder/where_column.test.ts",
  "./test/sql/query_builder/having_extra.test.ts",
  "./test/sql/query_builder/json_mutation_lock.test.ts",
  "./test/sql/query_builder/query_timeout.test.ts",
  "./test/sql/query_builder/window_distinct.test.ts",

  // Observer middleware tests
  "./test/sql/observers/add_observer.test.ts",
  "./test/sql/observers/observer_query_id.test.ts",

  // without primary key tests
  "./test/sql/without_pk/user_without_pk_json.test.ts",
  "./test/sql/without_pk/user_without_pk_json_extra.test.ts",
  "./test/sql/without_pk/user_without_pk_crud.test.ts",

  // bigint join test
  "./test/sql/bigint_pk/relations.test.ts",
  "./test/sql/bigint_pk/crud.test.ts",
  "./test/sql/bigint_pk/join.test.ts",
  "./test/sql/bigint_pk/relation_strategy.test.ts",

  // uuid
  "./test/sql/uuid_pk/relations.test.ts",
  "./test/sql/uuid_pk/crud.test.ts",
  "./test/sql/uuid_pk/join.test.ts",

  // update/delete returning on writes
  "./test/sql/update_returning/update_returning.test.ts",

  // write statements (CTEs, insertFrom, truncate options, guards)
  "./test/sql/write_statements/cte_writes.test.ts",
  "./test/sql/write_statements/insert_from.test.ts",
  "./test/sql/write_statements/raw_statement_writes.test.ts",
  "./test/sql/write_statements/truncate_options.test.ts",
  "./test/sql/write_statements/write_guards.test.ts",

  // autoUpdate column behaviour
  "./test/sql/auto_update_column.test.ts",
  "./test/sql/aggregate_columns.test.ts",

  // better-auth adapter (self-skips on unsupported dialects)
  "./test/better_auth/better_auth_adapter.test.ts",
  "./test/better_auth/better_auth_organization_plugin.test.ts",
  "./test/better_auth/better_auth_serial_id.test.ts",
];

const NON_SQL_TESTS = [
  {
    name: "define_model",
    path: "./test/sql/define_model/",
    runInBand: true,
  },
  {
    name: "use_connection",
    path: "./test/sql/use_connection/use_connection.test.ts",
  },
  { name: "mongo", path: "./test/mongo/crud_mongo.test.ts" },
  { name: "mongo_lazy_load", path: "./test/mongo/lazy_load_mongo.test.ts" },
  { name: "lazy_load", path: "./test/sql/lazy_load/lazy_load.test.ts" },
  {
    name: "jsonb_cast_sql_output",
    path: "./test/sql/query_builder/jsonb_cast_sql_output.test.ts",
  },
  { name: "to_zod_schema", path: "./test/sql/to_zod_schema.test.ts" },
  {
    name: "model_validate",
    path: "./test/sql/validation/model_validate.test.ts",
  },
  { name: "logger", path: "./test/utils/logger.test.ts" },
  {
    name: "on_conflict_sql_output",
    path: "./test/sql/on_conflict_sql_output.test.ts",
  },
  {
    name: "on_conflict_insert_sql_output",
    path: "./test/sql/query_builder/on_conflict_insert_sql_output.test.ts",
  },
  {
    name: "write_statements_sql_output",
    path: "./test/sql/query_builder/write_statements_sql_output.test.ts",
  },
  {
    name: "write_join_sql_output",
    path: "./test/sql/query_builder/write_join_sql_output.test.ts",
  },
  {
    name: "hint_comment_sql_output",
    path: "./test/sql/query_builder/hint_comment.test.ts",
  },
  {
    name: "check_constraint_sql_output",
    path: "./test/sql/check_constraint_sql_output.test.ts",
  },
  {
    name: "query_shape_sql_output",
    path: "./test/sql/query_builder/query_shape_sql_output.test.ts",
  },
  {
    name: "where_extra_sql_output",
    path: "./test/sql/query_builder/where_extra_sql_output.test.ts",
  },
  {
    name: "join_sql_output",
    path: "./test/sql/query_builder/join_sql_output.test.ts",
  },
  {
    name: "order_by_nulls_sql_output",
    path: "./test/sql/query_builder/order_by_nulls_sql_output.test.ts",
  },
  {
    name: "ergonomics_sql_output",
    path: "./test/sql/query_builder/ergonomics_sql_output.test.ts",
  },
  {
    name: "having_sql_output",
    path: "./test/sql/query_builder/having_sql_output.test.ts",
  },
  {
    name: "lock_json_mutation_sql_output",
    path: "./test/sql/query_builder/lock_json_mutation_sql_output.test.ts",
  },
  {
    name: "schema_builder_guards",
    path: "./test/sql/schema_builder_guards.test.ts",
  },
  {
    name: "window_distinct_sql_output",
    path: "./test/sql/query_builder/window_distinct_sql_output.test.ts",
  },
  {
    name: "update_returning_sql_output",
    path: "./test/sql/update_returning/update_returning_sql_output.test.ts",
  },
  { name: "redis", path: "./test/redis/redis.test.ts" },
  {
    name: "cache_in_memory",
    path: "./test/cache/in_memory_cache.test.ts",
  },
  {
    name: "cache_redis",
    path: "./test/cache/redis_cache.test.ts",
  },
  {
    name: "cache_sql",
    path: "./test/cache/sql_data_source_cache.test.ts",
  },
  {
    name: "pool_error_listener",
    path: "./test/sql/connection_management/pool_error_listener.test.ts",
  },
  {
    name: "release_connection_error",
    path: "./test/sql/transaction/release_connection_error.test.ts",
  },
  {
    name: "retry_policy",
    path: "./test/sql/connection_management/retry_policy.test.ts",
  },
  {
    name: "sqlite_memory_transaction",
    path: "./test/sql/transaction/sqlite_memory_transaction.test.ts",
  },
  {
    name: "lazy_stream",
    path: "./test/sql/lazy_load/lazy_stream.test.ts",
  },
  {
    name: "sqlite_connect_failure",
    path: "./test/sql/connection_management/sqlite_connect_failure.test.ts",
  },
  {
    name: "connect_concurrency",
    path: "./test/sql/connection_management/connect_concurrency.test.ts",
  },
  {
    name: "stream_client_release",
    path: "./test/sql/connection_management/stream_client_release.test.ts",
  },
  {
    name: "replication",
    path: "./test/replication/slaves.test.ts",
  },
  {
    name: "web_drivers",
    path: "./test/web/",
    config: "jest.web.config.js",
    nodeOptions: "--experimental-vm-modules",
    runInBand: true,
  },
];

const fileContainsTests = (filePath, testNames) => {
  try {
    const content = readFileSync(filePath, "utf-8");
    return testNames.some((testName) => content.includes(testName));
  } catch (error) {
    return false;
  }
};

const runSqlTest = async (file, environment, testNames = [], logs = false) => {
  if (file.includes("bigint_pk") && environment.type === "cockroachdb") {
    console.log(
      `  ⊘ Skipping ${file} on ${environment.type} (bigint pk not supported)`,
    );
    return;
  }

  const testNameFlags =
    testNames.length > 0
      ? testNames.map((name) => `-t "${name}"`).join(" ")
      : "";

  console.log(`  → Running on ${environment.type.toUpperCase()}...`);

  const dbLogsValue = logs ? "true" : "false";
  // better-auth is ESM-only (no CJS build); Jest can only load it via Node's native ESM loader,
  // which requires this flag. Scoped to just this file so the rest of the suite is unaffected.
  const nodeOptionsValue = file.includes("better_auth")
    ? "--experimental-vm-modules"
    : "";
  const command =
    `NODE_OPTIONS="${nodeOptionsValue}" DB_LOGS=${dbLogsValue} MSSQL_TRUST_SERVER_CERTIFICATE=true DB_TYPE=${environment.type} DB_HOST=${environment.host} DB_PORT=${environment.port} DB_USER=${environment.user} DB_PASSWORD=${environment.password} DB_DATABASE=${environment.database} npx jest --config=jest.config.js --colors --forceExit ${file} ${testNameFlags}`.trim();

  try {
    const { stdout, stderr } = await execAsync(command, {
      env: {
        ...process.env,
        NODE_OPTIONS: nodeOptionsValue,
        DB_LOGS: dbLogsValue,
        MSSQL_TRUST_SERVER_CERTIFICATE: "true",
        DB_TYPE: environment.type,
        DB_HOST: environment.host,
        DB_PORT: String(environment.port),
        DB_USER: environment.user,
        DB_PASSWORD: environment.password,
        DB_DATABASE: environment.database,
        ...(environment.type === "mysql"
          ? { DB_DRIVER_OPTIONS: '{"allowPublicKeyRetrieval":true}' }
          : {}),
        COLUMNS: "100",
      },
    });

    if (stdout) {
      process.stdout.write(stdout);
    }

    if (stderr) {
      process.stderr.write(stderr);
    }
    console.log(`  ✓ ${environment.type.toUpperCase()} completed`);
  } catch (error) {
    console.log(`  ✗ ${environment.type.toUpperCase()} failed`);
    throw new Error(`[${environment.type}] Failed: ${error.message}`);
  }
};

const runNonSqlTest = (test) => {
  console.log(`Running ${test.name}...`);
  const runInBandFlag = test.runInBand ? "--runInBand" : "";
  execSync(
    `npx jest --config=${test.config ?? "jest.config.js"} --colors --forceExit ${runInBandFlag} ${test.path}`,
    {
      stdio: "inherit",
      env: test.nodeOptions
        ? { ...process.env, NODE_OPTIONS: test.nodeOptions }
        : process.env,
    },
  );
};

const runTests = async (options) => {
  const {
    database: databases = [],
    testCase: testCases = [],
    file: files = [],
    logs = false,
  } = options;

  const invalidDbs = databases.filter((db) => !VALID_DB_TYPES.includes(db));
  if (invalidDbs.length > 0) {
    console.error(
      `Invalid database types: ${invalidDbs.join(", ")}. Valid types are: ${VALID_DB_TYPES.join(", ")}`,
    );
    process.exit(1);
  }

  const environmentsToRun =
    databases.length > 0
      ? databases.map((db) => ALL_SQL_ENVIRONMENTS[db])
      : Object.values(ALL_SQL_ENVIRONMENTS);

  let sqlTestsToRun = SQL_TESTS;
  let nonSqlTestsToRun = [];

  if (files.length) {
    sqlTestsToRun = SQL_TESTS.filter((test) => {
      const fileName = test.split("/").pop();
      return files.some((file) => test === file || fileName === file);
    });

    nonSqlTestsToRun = NON_SQL_TESTS.filter((test) => {
      const fileName = test.path.split("/").pop();
      return files.some(
        (file) => test.path === file || fileName === file || test.name === file,
      );
    });

    if (sqlTestsToRun.length === 0 && nonSqlTestsToRun.length === 0) {
      console.error(`No tests found matching files: ${files.join(", ")}`);
      process.exit(1);
    }
  }

  if (testCases.length && !files.length) {
    console.log(
      `🔍 Scanning test files for matching test cases: ${testCases.join(", ")}...\n`,
    );
    sqlTestsToRun = sqlTestsToRun.filter((test) =>
      fileContainsTests(test, testCases),
    );
    if (sqlTestsToRun.length === 0) {
      console.error(
        `No test files found containing test cases: ${testCases.join(", ")}`,
      );
      process.exit(1);
    }
    console.log(
      `✓ Found ${sqlTestsToRun.length} test file(s) with matching tests\n`,
    );
  }

  if (sqlTestsToRun.length > 0) {
    // Databases that cannot run at the same time. Everything else is independent:
    // each run is its own Jest process against its own server.
    const DATABASE_CONFLICTS = [
      ["mysql", "mariadb"],
      ["postgres", "cockroachdb"],
    ];
    const conflicts = (a, b) =>
      DATABASE_CONFLICTS.some(
        ([x, y]) =>
          (a.type === x && b.type === y) || (a.type === y && b.type === x),
      );
    const databaseWaves = [];
    for (const environment of environmentsToRun) {
      const wave = databaseWaves.find((group) =>
        group.every((member) => !conflicts(member, environment)),
      );
      if (wave) {
        wave.push(environment);
      } else {
        databaseWaves.push([environment]);
      }
    }

    for (const file of sqlTestsToRun) {
      console.log(`\n${"=".repeat(80)}`);
      console.log(`📋 Test File: ${file}`);
      console.log(`${"=".repeat(80)}\n`);

      console.log(
        `🔄 Running across ${environmentsToRun.length} database(s) in ${databaseWaves.length} wave(s)...\n`,
      );
      for (const wave of databaseWaves) {
        console.log(
          `  ⚡ Wave: ${wave.map((env) => env.type.toUpperCase()).join(", ")}`,
        );
        const results = await Promise.allSettled(
          wave.map((environment) =>
            runSqlTest(file, environment, testCases, logs),
          ),
        );
        const failed = results.find((result) => result.status === "rejected");
        if (failed) {
          console.error(failed.reason.message);
          process.exit(1);
        }
      }
      console.log(`\n✅ All databases completed for ${file}`);
    }
  }

  const shouldRunAllNonSqlTests =
    databases.length === 0 && testCases.length === 0 && files.length === 0;

  const shouldRunFilteredNonSqlTests =
    files.length > 0 && nonSqlTestsToRun.length > 0;

  if (shouldRunAllNonSqlTests) {
    console.log(`\n${"=".repeat(80)}`);
    console.log(
      `📦 Running Non-SQL specific Tests (Mongo, Redis, Cache, Replication)`,
    );
    console.log(`${"=".repeat(80)}\n`);

    for (const test of NON_SQL_TESTS) {
      try {
        console.log(`  → Running ${test.name}...`);
        runNonSqlTest(test);
        console.log(`  ✓ ${test.name} completed`);
      } catch (error) {
        console.log(`  ✗ ${test.name} failed`);
        console.error(`Error running ${test.name}`);
        process.exit(1);
      }
    }
  }

  if (shouldRunFilteredNonSqlTests) {
    console.log(`\n${"=".repeat(80)}`);
    console.log(`📦 Running Filtered Non-SQL Tests`);
    console.log(`${"=".repeat(80)}\n`);

    for (const test of nonSqlTestsToRun) {
      try {
        console.log(`  → Running ${test.name}...`);
        runNonSqlTest(test);
        console.log(`  ✓ ${test.name} completed`);
      } catch (error) {
        console.log(`  ✗ ${test.name} failed`);
        console.error(`Error running ${test.name}`);
        process.exit(1);
      }
    }
  }

  console.log(`\n${"=".repeat(80)}`);
  console.log(`🎉 ALL TESTS PASSED!`);
  console.log(`${"=".repeat(80)}\n`);
  process.exit(0);
};

const program = new Command();

program
  .name("test-runner")
  .description("Run test suite for Hysteria ORM")
  .option(
    "-d, --database <databases...>",
    `Run tests for specific database(s), valid databases are: ${VALID_DB_TYPES.join(", ")}`,
    [],
  )
  .option(
    "-t, --test-case <testCases...>",
    "Run specific test name(s) within files (passed to Jest -t)",
    [],
  )
  .option(
    "-f, --file <files...>",
    "Run specific file(s) by filename or full path",
    [],
  )
  .option("-l, --logs", "Enable database query logs (DB_LOGS=true)", false)
  .action(async (options) => {
    try {
      await runTests(options);
    } catch (error) {
      console.error("Test execution failed:", error.message);
      process.exit(1);
    }
  });

program.parse(process.argv);
