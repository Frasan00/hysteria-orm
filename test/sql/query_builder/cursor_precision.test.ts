/**
 * A timestamp column can hold microseconds, while the driver hands it to JS as
 * a Date (millisecond precision). The cursor used to be built from that row
 * value, so a page ending inside a millisecond round-tripped a truncated cursor
 * and the next page repeated or skipped the rows stored in the remaining
 * microseconds.
 */

import { env } from "../../../src/env/env";
import { col, defineModel } from "../../../src/sql/models/define_model";
import { SqlDataSource } from "../../../src/sql/sql_data_source";

const CursorPrecisionProbe = defineModel("cursor_precision_probe", {
  columns: {
    id: col.increment(),
    label: col.string(),
    createdAt: col.datetime(),
  },
});

const rows = [
  ["a", "2020-01-01 00:00:00.123100"],
  ["b", "2020-01-01 00:00:00.123200"],
  ["c", "2020-01-01 00:00:00.123300"],
  ["d", "2020-01-01 00:00:00.124100"],
  ["e", "2020-01-01 00:00:00.125100"],
];

let sql: SqlDataSource;

beforeAll(async () => {
  sql = new SqlDataSource();
  await sql.connect();
  await sql.schema().dropTableIfExists("cursor_precision_probe");
  await sql.schema().createTable("cursor_precision_probe", (table) => {
    table.increment("id").primaryKey();
    table.varchar("label", 10);
    table.timestamp("created_at", { precision: 6 });
  });
  await sql.rawQuery(
    `insert into cursor_precision_probe (label, created_at) values ${rows
      .map(([label, at]) => `('${label}', '${at}')`)
      .join(", ")}`,
  );
});

afterAll(async () => {
  await sql.schema().dropTableIfExists("cursor_precision_probe");
  await sql.disconnect();
});

describe(`[${env.DB_TYPE}] cursor pagination precision`, () => {
  test("pages through model rows inside the same millisecond", async () => {
    const page1 = await sql
      .from(CursorPrecisionProbe)
      .orderBy("createdAt", "asc")
      .paginateWithCursor(2);
    expect(page1.data.map((row) => row.label)).toEqual(["a", "b"]);
    expect(page1.nextCursor).not.toBeNull();
    expect(Object.keys(page1.data[0] as object)).not.toContain(
      "__hysteria_cursor_0",
    );

    const page2 = await sql
      .from(CursorPrecisionProbe)
      .orderBy("createdAt", "asc")
      .paginateWithCursor(2, page1.nextCursor!);
    expect(page2.data.map((row) => row.label)).toEqual(["c", "d"]);

    const page3 = await sql
      .from(CursorPrecisionProbe)
      .orderBy("createdAt", "asc")
      .paginateWithCursor(2, page2.nextCursor!);
    expect(page3.data.map((row) => row.label)).toEqual(["e"]);
  });

  test("leaves aggregate aliases out of the cursor select", async () => {
    const page = await sql
      .from(CursorPrecisionProbe)
      .selectFunc("max", "created_at", "last")
      .orderBy("last", "asc")
      .paginateWithCursor(1);
    expect(page.data).toHaveLength(1);
    expect(page.hasMore).toBe(false);
  });

  test("pages on a numeric ordering column", async () => {
    const page1 = await sql
      .from(CursorPrecisionProbe)
      .orderBy("id", "asc")
      .paginateWithCursor(2);
    expect(page1.data.map((row) => row.label)).toEqual(["a", "b"]);

    const page2 = await sql
      .from(CursorPrecisionProbe)
      .orderBy("id", "asc")
      .paginateWithCursor(2, page1.nextCursor!);
    expect(page2.data.map((row) => row.label)).toEqual(["c", "d"]);
  });

  test("pages through raw rows inside the same millisecond", async () => {
    const page1 = await sql
      .from("cursor_precision_probe")
      .select("label", "created_at")
      .orderBy("created_at", "asc")
      .paginateWithCursor(2);
    expect(page1.data.map((row) => row.label)).toEqual(["a", "b"]);
    expect(Object.keys(page1.data[0] as object)).not.toContain(
      "__hysteria_cursor_0",
    );

    const page2 = await sql
      .from("cursor_precision_probe")
      .select("label", "created_at")
      .orderBy("created_at", "asc")
      .paginateWithCursor(2, page1.nextCursor!);
    expect(page2.data.map((row) => row.label)).toEqual(["c", "d"]);

    const page3 = await sql
      .from("cursor_precision_probe")
      .select("label", "created_at")
      .orderBy("created_at", "asc")
      .paginateWithCursor(2, page2.nextCursor!);
    expect(page3.data.map((row) => row.label)).toEqual(["e"]);
  });
});
