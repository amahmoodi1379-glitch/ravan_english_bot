import { Env } from "../types";
import { queryOne, queryAll, execute, prepare, batch, SqlGuard } from "./client";
import { getTextQuestionTypePrioritySql } from "./question_priority";

export interface DbTextQuestion {
  id: number;
  text_id: number;
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: string;
  explanation_text: string | null;
  question_type: string | null;
}

/**
 * Aggregate how all users FIRST answered a specific reading-comprehension question.
 * A user may answer the same question across multiple sessions; we take each user's
 * earliest answered attempt (by answered_at) so the stats reflect first attempts.
 */
export async function getTextQuestionAnswerStats(
  env: Env,
  questionId: number
): Promise<{ correct: number; incorrect: number; total: number }> {
  const row = await queryOne<{ correct: number; incorrect: number; total: number }>(
    env,
    `
    SELECT
      COALESCE(SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END), 0) as correct,
      COALESCE(SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END), 0) as incorrect,
      COUNT(*) as total
    FROM (
      SELECT is_correct,
             ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY answered_at ASC, id ASC) AS rn
      FROM user_text_question_history
      WHERE question_id = ?
        AND answered_at IS NOT NULL
    )
    WHERE rn = 1
    `,
    [questionId]
  );
  return row ?? { correct: 0, incorrect: 0, total: 0 };
}

/**
 * Count how many questions exist for a reading text.
 * Used to size an exam session so that ALL of a text's questions are asked.
 * @param env - The worker environment containing the D1 database binding
 * @param textId - The reading text ID
 * @returns The number of questions registered for the text
 */
export async function getTextQuestionCount(env: Env, textId: number): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    env,
    `SELECT COUNT(*) AS cnt FROM text_questions WHERE text_id = ?`,
    [textId]
  );
  return row?.cnt ?? 0;
}

export interface ReadingSession {
  id: number;
  user_id: number;
  text_id: number;
  status: string;
  num_correct: number;
  num_questions: number;
  xp_gained: number;
  started_at: string;
  completed_at: string | null;
}

/**
 * Create a new reading session for a user and text.
 * @param env - The worker environment containing the D1 database binding
 * @param userId - The user ID starting the reading session
 * @param textId - The text ID to create a session for
 * @param numQuestions - Maximum number of questions in this session (defaults to 3)
 * @returns The newly created ReadingSession record
 */
export async function createReadingSession(env: Env, userId: number, textId: number, numQuestions: number = 3): Promise<ReadingSession> {
  const now = new Date().toISOString();
  await execute(env, `INSERT INTO reading_sessions (user_id, text_id, status, num_correct, num_questions, xp_gained, started_at) VALUES (?, ?, 'in_progress', 0, ?, 0, ?)`, [userId, textId, numQuestions, now]);
  const session = await queryOne<ReadingSession>(env, `SELECT * FROM reading_sessions WHERE user_id = ? AND text_id = ? ORDER BY id DESC LIMIT 1`, [userId, textId]);
  if (!session) throw new Error("Failed to create reading session");
  return session;
}

/**
 * Retrieve a reading session by its ID.
 * @param env - The worker environment containing the D1 database binding
 * @param id - The reading session ID
 * @returns The ReadingSession record, or null if not found
 */
export async function getReadingSessionById(env: Env, id: number): Promise<ReadingSession | null> {
  return await queryOne<ReadingSession>(env, `SELECT * FROM reading_sessions WHERE id = ?`, [id]);
}

/**
 * Get answer statistics (total answered and correct count) for a reading session.
 * @param env - The worker environment containing the D1 database binding
 * @param sessionId - The reading session ID
 * @returns An object with total and correct counts
 */
export async function getSessionStats(env: Env, sessionId: number): Promise<{ total: number; correct: number }> {
  const row = await queryOne<{ total: number; correct: number | null }>(env, `SELECT COUNT(*) AS total, SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct FROM user_text_question_history WHERE reading_session_id = ?`, [sessionId]);
  return { total: row?.total ?? 0, correct: row?.correct ?? 0 };
}

/**
 * Prepare a statement to update the XP gained for a reading session.
 * @param env - The worker environment containing the D1 database binding
 * @param sessionId - The reading session ID to update
 * @param xp - The XP amount to set
 * @returns A D1PreparedStatement ready for batching
 */
export function prepareUpdateSessionXp(env: Env, sessionId: number, xp: number, guard?: SqlGuard): D1PreparedStatement {
  return prepare(
    env,
    `UPDATE reading_sessions SET xp_gained = ? WHERE id = ?${guard ? ` AND ${guard.sql}` : ""}`,
    [xp, sessionId, ...(guard ? guard.params : [])]
  );
}

/**
 * Count newly correct answers in a session (correct for the first time across all sessions).
 * @param env - The worker environment containing the D1 database binding
 * @param sessionId - The reading session ID to check
 * @param userId - The user ID
 * @returns The count of questions answered correctly for the first time
 */
export async function getNewCorrectCount(env: Env, sessionId: number, userId: number): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM user_text_question_history h
    LEFT JOIN user_text_question_history old
      ON old.user_id = h.user_id
      AND old.question_id = h.question_id
      AND old.is_correct = 1
      AND old.reading_session_id != h.reading_session_id
    WHERE h.reading_session_id = ?
      AND h.is_correct = 1
      AND old.id IS NULL
    `,
    [sessionId]
  );
  return row?.cnt ?? 0;
}

// --- Exam with all questions at once ---

/** A question of a reading exam together with its position ("سوال idx از total"). */
export interface ExamQuestion extends DbTextQuestion {
  idx: number;
  total: number;
}

/**
 * Add every question of the session's text that is not in the session yet,
 * in exam order (question-type priority, never-seen-before first, then random),
 * and return the newly added questions with their position in the exam.
 *
 * The exam shows ALL questions at once so the learner can scroll, answer in any
 * order and change answers before finishing; the history row's id order is the
 * question order everywhere (question header, answer key). Each insert is
 * guarded by NOT EXISTS so a duplicate call never adds a question twice.
 */
export async function addRemainingExamQuestions(
  env: Env,
  session: ReadingSession,
  userId: number
): Promise<ExamQuestion[]> {
  const typePrioritySql = getTextQuestionTypePrioritySql("COALESCE(q.question_type, 'reading')");
  const pending = await queryAll<DbTextQuestion>(
    env,
    `
    SELECT q.id, q.text_id, q.question_text, q.option_a, q.option_b, q.option_c, q.option_d,
           q.correct_option, q.explanation_text, q.question_type
    FROM text_questions q
    WHERE q.text_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM user_text_question_history h
        WHERE h.reading_session_id = ? AND h.question_id = q.id
      )
    ORDER BY
      ${typePrioritySql},
      CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM user_text_question_history h
          WHERE h.user_id = ? AND h.text_id = ? AND h.question_id = q.id
        ) THEN 0
        ELSE 1
      END,
      RANDOM()
    `,
    [session.text_id, session.id, userId, session.text_id]
  );
  if (pending.length === 0) return [];

  const now = new Date().toISOString();
  await batch(
    env,
    pending.map((q) =>
      prepare(
        env,
        `INSERT INTO user_text_question_history (user_id, text_id, question_id, reading_session_id, shown_at)
         SELECT ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM user_text_question_history
           WHERE reading_session_id = ? AND question_id = ?
         )`,
        [userId, session.text_id, q.id, session.id, now, session.id, q.id]
      )
    )
  );

  // Positions come from the stored rows so they match what the answer key shows.
  const rows = await queryAll<{ question_id: number }>(
    env,
    `SELECT question_id FROM user_text_question_history WHERE reading_session_id = ? ORDER BY id ASC`,
    [session.id]
  );
  const total = rows.length;
  const position = new Map<number, number>();
  rows.forEach((r, i) => position.set(r.question_id, i + 1));

  return pending
    .filter((q) => position.has(q.id))
    .map((q) => ({ ...q, idx: position.get(q.id)!, total }))
    .sort((a, b) => a.idx - b.idx);
}

/**
 * Load one question of a session with its position in the exam, or null when
 * the question is not part of this user's session.
 */
export async function getExamQuestion(
  env: Env,
  sessionId: number,
  userId: number,
  questionId: number
): Promise<ExamQuestion | null> {
  return await queryOne<ExamQuestion>(
    env,
    `
    SELECT q.id, q.text_id, q.question_text, q.option_a, q.option_b, q.option_c, q.option_d,
           q.correct_option, q.explanation_text, q.question_type,
           (SELECT COUNT(*) FROM user_text_question_history h2
             WHERE h2.reading_session_id = h.reading_session_id AND h2.id <= h.id) AS idx,
           (SELECT COUNT(*) FROM user_text_question_history h3
             WHERE h3.reading_session_id = h.reading_session_id) AS total
    FROM user_text_question_history h
    JOIN text_questions q ON q.id = h.question_id
    WHERE h.reading_session_id = ? AND h.user_id = ? AND h.question_id = ?
    `,
    [sessionId, userId, questionId]
  );
}

/**
 * Positions (1-based, in exam order) of the questions the user has not answered yet.
 */
export async function getUnansweredPositions(env: Env, sessionId: number): Promise<number[]> {
  const rows = await queryAll<{ answered: number }>(
    env,
    `SELECT CASE WHEN answered_at IS NULL THEN 0 ELSE 1 END AS answered
     FROM user_text_question_history WHERE reading_session_id = ? ORDER BY id ASC`,
    [sessionId]
  );
  const out: number[] = [];
  rows.forEach((r, i) => { if (!r.answered) out.push(i + 1); });
  return out;
}
