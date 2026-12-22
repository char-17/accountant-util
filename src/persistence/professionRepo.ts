import type Database from "@tauri-apps/plugin-sql";
import type { Profession } from "../domain/types";
import { getAvailableColor } from "../utils/colors";
import { foldGreek } from "../utils/greek";

// Same shape as taskRepo: snake_case columns aliased to camelCase, and booleans
// normalised in JS because drivers disagree about typing them.
const PROFESSION_COLUMNS = `
  id,
  name,
  description,
  color,
  is_active AS isActive,
  created_at AS createdAt,
  updated_at AS updatedAt
`;

const toBool = (v: unknown): boolean => v === 1 || v === true || v === "1";

const normalize = (rows: Array<Record<string, unknown>>): Profession[] =>
  rows.map((r) => ({
    ...(r as unknown as Profession),
    isActive: toBool(r.isActive),
  }));

export async function getAllProfessions(db: Database): Promise<Profession[]> {
  return normalize(await db.select<Array<Record<string, unknown>>>(
    `SELECT ${PROFESSION_COLUMNS} FROM professions ORDER BY name`
  ));
}

export async function getActiveProfessions(db: Database): Promise<Profession[]> {
  return normalize(await db.select<Array<Record<string, unknown>>>(
    `SELECT ${PROFESSION_COLUMNS} FROM professions WHERE is_active = 1 ORDER BY name`
  ));
}

export async function createProfession(
  db: Database,
  data: Pick<Profession, "name" | "description" | "color">
): Promise<number> {
  const result = await db.execute(
    "INSERT INTO professions (name, description, color) VALUES ($1, $2, $3)",
    [data.name.trim(), data.description?.trim() || null, data.color]
  );
  return result.lastInsertId ?? 0;
}

export async function updateProfession(
  db: Database,
  id: number,
  data: Partial<Pick<Profession, "name" | "description" | "color" | "isActive">>
): Promise<void> {
  const name = data.name?.trim();
  // null and "" both mean "no description": the textarea hands back an empty
  // string, and the row's own null means it was never set. Both clear it.
  const description =
    data.description === undefined ? undefined : data.description?.trim() || null;

  await db.execute(
    `UPDATE professions SET
       name = COALESCE($1, name),
       description = CASE WHEN $6 THEN $2 ELSE description END,
       color = COALESCE($3, color),
       is_active = COALESCE($4, is_active),
       updated_at = datetime('now')
     WHERE id = $5`,
    [
      name || null,
      description ?? null,
      // COALESCE here, unlike the profession_id flag in clientRepo: there is
      // no "no colour" to express. A caller that omits it leaves the row alone,
      // and the form always sends one, so the NOT NULL column is never at risk.
      data.color || null,
      data.isActive === undefined ? null : data.isActive ? 1 : 0,
      id,
      Number(data.description !== undefined),
    ]
  );
}

/** The colours already taken, so the picker can offer the free ones first. */
export async function getUsedProfessionColors(db: Database): Promise<string[]> {
  const rows = await db.select<Array<{ color: string }>>(
    "SELECT color FROM professions WHERE is_active = 1"
  );
  return rows.map((r) => r.color);
}

/** The detach_profession trigger clears client links in the same statement. */
export async function deleteProfession(db: Database, id: number): Promise<void> {
  await db.execute("DELETE FROM professions WHERE id = $1", [id]);
}

/**
 * The professions a new database starts with.
 *
 * A list of professions is a vocabulary, and an empty one forces the accountant
 * to invent the common categories before they can classify anyone. These are the
 * ones an accountant in Greece meets first. They are a starting point, not a
 * closed set - the catalogue is fully editable, and deleting one of these leaves
 * it deleted.
 */
export const DEFAULT_PROFESSIONS = [
  "Εννοικιαζόμενα Δωμάτια",
  "Ξενοδοχείο",
  "Εργολάβος",
  "Μηχανικός",
  "Τεχνήτης",
  "Εμπόριο",
  "Παροχή Υπηρεσιών",
] as const;

/**
 * Seed a never-used catalogue in one statement, even if two windows start
 * together. AUTOINCREMENT keeps its high-water mark after the last deletion.
 */
export async function seedDefaultProfessions(db: Database): Promise<number> {
  const colors: string[] = [];
  const values = DEFAULT_PROFESSIONS.flatMap(name => {
    const color = getAvailableColor(colors);
    colors.push(color);
    return [name, color];
  });
  const rows = DEFAULT_PROFESSIONS.map((_, i) => `($${2 * i + 1}, $${2 * i + 2})`);
  const result = await db.execute(
    `WITH defaults(name, color) AS (VALUES ${rows.join(", ")})
     INSERT INTO professions (name, color)
     SELECT name, color FROM defaults
     WHERE NOT EXISTS (SELECT 1 FROM professions)
       AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='professions' AND seq>0)`,
    values
  );
  return result.rowsAffected;
}

/**
 * Whether another profession already holds this name.
 *
 * Folded in JS, same as the client and task checks - see the comment in
 * clientRepo.clientNameExists for why SQL cannot do this.
 */
export async function professionNameExists(
  db: Database,
  name: string,
  excludeId?: number
): Promise<boolean> {
  const results = await db.select<Array<{ id: number; name: string }>>(
    "SELECT id, name FROM professions WHERE id != $1",
    [excludeId ?? -1]
  );
  const target = foldGreek(name);
  return results.some((row) => foldGreek(row.name) === target);
}

export async function countClientsWithProfession(
  db: Database,
  id: number
): Promise<number> {
  const rows = await db.select<Array<{ count: number }>>(
    "SELECT COUNT(*) as count FROM clients WHERE profession_id = $1",
    [id]
  );
  return rows[0]?.count ?? 0;
}

/**
 * The same count for every profession, keyed by id.
 *
 * Asked of the database rather than counted off the client list in memory: that
 * list is what the search box filters, so while a search is typed it holds a
 * subset, and a delete confirmation built from it would understate how many
 * clients it is about to detach.
 */
export async function getProfessionClientCounts(
  db: Database
): Promise<Record<number, number>> {
  const rows = await db.select<Array<{ professionId: number; count: number }>>(
    `SELECT profession_id AS professionId, COUNT(*) as count
       FROM clients
      WHERE profession_id IS NOT NULL
      GROUP BY profession_id`
  );
  return Object.fromEntries(rows.map((r) => [r.professionId, r.count]));
}
