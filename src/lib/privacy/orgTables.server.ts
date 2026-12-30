import "server-only";

import { sql, type SQL } from "drizzle-orm";
import type { LeadExecutor } from "@/lib/leads/records";
import { INHERITED, SCOPED_TABLES } from "@/lib/tenancy/registry";

/**
 * What the database itself says about an organization's tables: columns, and
 * which rows hang off which. Erasing, exporting and deleting all read it, so
 * a table added later is covered without anyone remembering to list it.
 */

export type Column = { name: string; type: string; notNull: boolean };
export type ForeignKey = {
  child: string;
  childColumns: string[];
  parent: string;
  parentColumns: string[];
  /** a no action, r restrict, c cascade, n set null */
  onDelete: string;
};
export type OrgTables = {
  /** Every table that holds an organization's data. */
  names: string[];
  columns: Map<string, Column[]>;
  foreignKeys: ForeignKey[];
};

const SCOPED = new Map(SCOPED_TABLES.map(({ table, column }) => [table, column]));

let cached: OrgTables | undefined;

export async function orgTables(executor: Pick<LeadExecutor, "execute">): Promise<OrgTables> {
  if (cached) return cached;
  const columnRows = await executor.execute<{ table: string; name: string; type: string; not_null: boolean }>(sql`
    select c.relname as "table", a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as not_null
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
    order by c.relname, a.attnum`);
  const keyRows = await executor.execute<{ child: string; parent: string; child_columns: string[]; parent_columns: string[]; on_delete: string }>(sql`
    select child.relname as child, parent.relname as parent, k.confdeltype::text as on_delete,
      (select json_agg(a.attname order by x.n) from unnest(k.conkey) with ordinality x(num, n) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = x.num) as child_columns,
      (select json_agg(a.attname order by x.n) from unnest(k.confkey) with ordinality x(num, n) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = x.num) as parent_columns
    from pg_constraint k join pg_class child on child.oid = k.conrelid join pg_class parent on parent.oid = k.confrelid
    where k.contype = 'f' and child.relnamespace = 'public'::regnamespace
    order by child.relname, k.conname`);
  const columns = new Map<string, Column[]>();
  for (const row of columnRows) {
    const list = columns.get(row.table) ?? [];
    list.push({ name: row.name, type: row.type, notNull: row.not_null });
    columns.set(row.table, list);
  }
  const names = [...SCOPED.keys(), ...Object.keys(INHERITED)].filter((name) => columns.has(name));
  cached = {
    names,
    columns,
    foreignKeys: keyRows.map((row) => ({
      child: row.child, parent: row.parent, childColumns: row.child_columns, parentColumns: row.parent_columns, onDelete: row.on_delete,
    })),
  };
  return cached;
}

export const id = (name: string) => sql.identifier(name);

/** `<table>` rows that belong to the organization, as a WHERE condition on the unaliased table. */
export function belongsTo(tables: OrgTables, table: string, organizationId: string): SQL {
  const column = SCOPED.get(table);
  if (column) return sql`${id(table)}.${id(column)} = ${organizationId}`;
  const parent = INHERITED[table];
  const required = (key: ForeignKey) =>
    key.childColumns.every((name) => tables.columns.get(table)!.find((c) => c.name === name)!.notNull);
  const key = tables.foreignKeys.find((fk) => fk.child === table && fk.parent === parent && required(fk));
  if (!key) throw new Error(`${table} has no required link to ${parent}`);
  const list = (names: string[], owner: string) => sql.join(names.map((name) => sql`${id(owner)}.${id(name)}`), sql`, `);
  return sql`(${list(key.childColumns, table)}) in (select ${list(key.parentColumns, parent)} from ${id(parent)} where ${belongsTo(tables, parent, organizationId)})`;
}

/** A list of ids as a subquery, whatever type the column is. */
export function idList(ids: Iterable<string>, type: string): SQL {
  if (type !== "uuid" && type !== "text") throw new Error(`Unexpected id type ${type}`);
  return sql`(select value::${sql.raw(type)} from jsonb_array_elements_text(${JSON.stringify([...ids])}::text::jsonb))`;
}
