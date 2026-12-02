import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

import { BUILTIN_ROLE_CATALOG } from "./builtin-role-catalog.ts";

// Lazy init: DATABASE_URL may be absent at build time (same pattern as
// agent/lib/receipts-db.ts).
let _sql: NeonQueryFunction<false, false> | null = null;
let ensured: Promise<void> | null = null;

function sql(): NeonQueryFunction<false, false> {
  if (_sql === null) _sql = neon(process.env.DATABASE_URL!);
  return _sql;
}

async function ensureTable(): Promise<void> {
  ensured ??= (async () => {
    await sql()`
      CREATE TABLE IF NOT EXISTS web_chat_threads (
        id text PRIMARY KEY,
        title text NOT NULL,
        updated_at bigint NOT NULL,
        chat jsonb NOT NULL DEFAULT '{}'::jsonb
      )
    `;
    await sql()`
      ALTER TABLE web_chat_threads
        ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false
    `;
    await sql()`
      ALTER TABLE web_chat_threads
        ADD COLUMN IF NOT EXISTS renamed boolean NOT NULL DEFAULT false
    `;
    await sql()`
      ALTER TABLE web_chat_threads
        ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'web'
    `;
    await sql()`ALTER TABLE web_chat_threads ADD COLUMN IF NOT EXISTS owner_id text`;
    await sql()`ALTER TABLE web_chat_threads ADD COLUMN IF NOT EXISTS agent_id text`;
    await sql()`ALTER TABLE web_chat_threads ADD COLUMN IF NOT EXISTS role_id text`;
  })();
  await ensured;
}

/** Who started the thread: the user, a fired reminder, or a webhook event. */
export type ThreadOrigin = "web" | "reminder" | "webhook" | "email" | "notification" | "voice";

export interface ThreadMetaRow {
  title: string;
  updatedAt: number;
  pinned: boolean;
  renamed: boolean;
  origin?: ThreadOrigin;
  agentId?: string;
  agentName?: string;
  roleId?: string;
  roleName?: string;
}

export interface ThreadRow extends ThreadMetaRow {
  id: string;
}

function toOrigin(value: unknown): ThreadOrigin {
  return value === "reminder" ||
    value === "webhook" ||
    value === "email" ||
    value === "notification" ||
    value === "voice"
    ? value
    : "web";
}

export async function listThreads(ownerId: string): Promise<ThreadRow[]> {
  await ensureTable();
  const rows = await sql()`
    SELECT t.id, t.title, t.updated_at, t.pinned, t.renamed, t.origin, t.agent_id, t.role_id, a.name AS agent_name
    FROM web_chat_threads t LEFT JOIN agents a ON a.owner_id=t.owner_id AND a.id=t.agent_id
    WHERE t.owner_id = ${ownerId} ORDER BY t.updated_at DESC
  `;
  return rows.map((row) => ({
    id: row.id as string,
    title: row.title as string,
    updatedAt: Number(row.updated_at),
    pinned: Boolean(row.pinned),
    renamed: Boolean(row.renamed),
    origin: toOrigin(row.origin),
    agentId: nullableThreadText(row.agent_id),
    agentName: nullableThreadText(row.agent_name),
    roleId: nullableThreadText(row.role_id),
    roleName: BUILTIN_ROLE_CATALOG.roles.find((role) => role.id === row.role_id)?.name,
  }));
}

function nullableThreadText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface ThreadSearchResult {
  id: string;
  title: string;
  updatedAt: number;
  /** Short excerpt around the first message-content match, if any. */
  snippet: string | null;
}

/**
 * Case-insensitive full-text search over thread titles and message content.
 * Read both Eve 1.0 deliveries/replies and pre-upgrade messages from the saved
 * event log. Limit the scan to the authenticated owner's threads.
 */
export async function searchThreads(ownerId: string, query: string, limit: number): Promise<ThreadSearchResult[]> {
  await ensureTable();
  const escaped = query.replace(/[%_\\]/g, (char) => `\\${char}`);
  const pattern = `%${escaped}%`;
  const rows = await sql()`
    SELECT id, title, updated_at, body FROM (
      SELECT id, title, updated_at,
        coalesce(
          (SELECT string_agg(
             CASE
               WHEN event->>'type' = 'delivery.consumed' THEN
                 (SELECT string_agg(part->>'text', '' ORDER BY part_index)
                    FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(event->'data'->'parts') = 'array' THEN event->'data'->'parts' ELSE '[]'::jsonb END
                    ) WITH ORDINALITY AS parts(part, part_index)
                   WHERE part->>'kind' = 'text')
               WHEN event->>'type' = 'content.completed'
                 AND event->'data'->>'kind' = 'text'
                 AND event->'data'->>'phase' = 'reply'
                 AND jsonb_typeof(event->'data'->'value') = 'string'
                 THEN event->'data'->>'value'
               WHEN event->>'type' = 'message.completed'
                 OR (event->>'type' = 'message.received' AND event->'data'->>'kind' IS DISTINCT FROM 'execution.background_task')
                 THEN event->'data'->>'message'
             END, E'\n' ORDER BY event_index)
             FROM jsonb_array_elements(
               CASE WHEN jsonb_typeof(chat->'events') = 'array' THEN chat->'events' ELSE '[]'::jsonb END
             ) WITH ORDINALITY AS events(event, event_index)),
          ''
        ) AS body
      FROM web_chat_threads
      WHERE owner_id = ${ownerId}
    ) AS threads
    WHERE title ILIKE ${pattern} OR body ILIKE ${pattern}
    ORDER BY updated_at DESC
    LIMIT ${limit}
  `;
  const needle = query.toLowerCase();
  return rows.map((row) => {
    const body = row.body as string;
    const at = body.toLowerCase().indexOf(needle);
    let snippet: string | null = null;
    if (at >= 0) {
      const start = Math.max(0, at - 40);
      const end = Math.min(body.length, at + needle.length + 60);
      snippet =
        `${start > 0 ? "…" : ""}${body.slice(start, end).replaceAll("\n", " ").trim()}` +
        `${end < body.length ? "…" : ""}`;
    }
    return {
      id: row.id as string,
      title: row.title as string,
      updatedAt: Number(row.updated_at),
      snippet,
    };
  });
}

/** Returns the stored chat payload, or null when the thread doesn't exist. */
export async function getThreadChat(ownerId: string, id: string): Promise<unknown | null> {
  await ensureTable();
  const rows = await sql()`SELECT chat FROM web_chat_threads WHERE owner_id=${ownerId} AND id = ${id}`;
  return rows.length > 0 ? rows[0].chat : null;
}

// Origin is written once on insert and never updated: rename/pin/chat writes
// from the UI must not reset a reminder/webhook thread back to "web".
export async function upsertThread(
  ownerId: string,
  id: string,
  meta: ThreadMetaRow,
  chat: unknown,
): Promise<void> {
  await ensureTable();
  await assertThreadOwner(ownerId, id);
  const rows = await sql()`
    INSERT INTO web_chat_threads (id, owner_id, agent_id, role_id, title, updated_at, pinned, renamed, origin, chat)
    VALUES (${id}, ${ownerId}, ${meta.agentId ?? null}, ${meta.roleId ?? null}, ${meta.title}, ${meta.updatedAt}, ${meta.pinned}, ${meta.renamed},
            ${meta.origin ?? "web"}, ${JSON.stringify(chat)}::jsonb)
    ON CONFLICT (id) DO UPDATE
      SET title = EXCLUDED.title,
          updated_at = EXCLUDED.updated_at,
          pinned = EXCLUDED.pinned,
          renamed = EXCLUDED.renamed,
          chat = EXCLUDED.chat,
          agent_id = coalesce(web_chat_threads.agent_id, EXCLUDED.agent_id),
          role_id = coalesce(web_chat_threads.role_id, EXCLUDED.role_id)
      WHERE web_chat_threads.owner_id = EXCLUDED.owner_id
    RETURNING id
  `;
  // The preflight owner check gives a clear error for the usual case. The
  // conflict predicate is still the final guard if another owner inserts the
  // same id between that check and this statement.
  if (rows.length === 0) throw new ThreadOwnerConflictError();
}

/** Updates thread metadata (rename, pin) without touching the chat payload. */
export async function upsertThreadMeta(ownerId: string, id: string, meta: ThreadMetaRow): Promise<void> {
  await ensureTable();
  await assertThreadOwner(ownerId, id);
  const rows = await sql()`
    INSERT INTO web_chat_threads (id, owner_id, agent_id, role_id, title, updated_at, pinned, renamed, origin)
    VALUES (${id}, ${ownerId}, ${meta.agentId ?? null}, ${meta.roleId ?? null}, ${meta.title}, ${meta.updatedAt}, ${meta.pinned}, ${meta.renamed},
            ${meta.origin ?? "web"})
    ON CONFLICT (id) DO UPDATE
      SET title = EXCLUDED.title,
          updated_at = EXCLUDED.updated_at,
          pinned = EXCLUDED.pinned,
          renamed = EXCLUDED.renamed,
          agent_id = coalesce(web_chat_threads.agent_id, EXCLUDED.agent_id),
          role_id = coalesce(web_chat_threads.role_id, EXCLUDED.role_id)
      WHERE web_chat_threads.owner_id = EXCLUDED.owner_id
    RETURNING id
  `;
  if (rows.length === 0) throw new ThreadOwnerConflictError();
}

export async function deleteThread(ownerId: string, id: string): Promise<void> {
  await ensureTable();
  await sql()`DELETE FROM web_chat_threads WHERE owner_id=${ownerId} AND id = ${id}`;
}

export class ThreadOwnerConflictError extends Error {
  constructor() {
    super("Thread belongs to another owner.");
    this.name = "ThreadOwnerConflictError";
  }
}

export async function assertThreadOwner(ownerId: string, id: string): Promise<void> {
  await ensureTable();
  const rows = await sql()`SELECT owner_id FROM web_chat_threads WHERE id=${id} LIMIT 1`;
  if (rows[0] && rows[0].owner_id !== ownerId) throw new ThreadOwnerConflictError();
}
