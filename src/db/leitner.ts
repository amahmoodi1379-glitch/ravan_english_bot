import { Env } from "../types";
import { queryOne, queryAll, execute, prepare, SqlGuard } from "./client";
import { schedule, Rating, CardState, FsrsCard } from "../utils/fsrs";
import { LEITNER_LEECH_THRESHOLD } from "../config/constants";

/**
 * Produces an ISO 8601 formatted "now" expression for SQLite that matches both
 * the format AND the time basis of next_review_date.
 *
 * next_review_date is always written in real UTC (JS `new Date().toISOString()`
 * for new cards, and `addDaysToIso()` on a real-UTC instant for reviewed cards),
 * so the due check is an instant-vs-instant comparison and must use real UTC too.
 * No timezone offset is applied here: this is not a civil-day bucketing query, it
 * compares the scheduled review instant against the current instant. (Applying an
 * Iran offset would surface cards ~3.5h before their scheduled time.)
 *
 * Result format: 2024-01-15T10:30:00.000Z
 * SQLite strftime('%Y-%m-%dT%H:%M:%fZ', 'now') produces this exact format, which
 * allows sargable index-backed comparisons without wrapping the column.
 */
const NOW_ISO = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;


export interface DbWord {
  id: number;
  english: string;
  persian: string;
  level: number;
  lesson_name: string | null;
  synonyms: string | null;
  antonyms: string | null;
  order_index: number;
  // Present only when the word was drawn from an existing FSRS state row
  // (review / leech modes). New-word picks leave it undefined → treated as stage 1.
  question_stage?: number;
}

export interface UserWordState {
  id: number;
  user_id: number;
  word_id: number;
  interval_days: number;
  repetitions: number;
  ease_factor: number;
  next_review_date: string;
  last_reviewed_at: string | null;
  ignored: number;
  correct_streak: number;
  question_stage: number;
  // FSRS fields
  stability: number;
  difficulty: number;
  card_state: number;
  lapses: number;
  reps: number;
}

export interface ReviewStats {
  correct: number;
  incorrect: number;
  total: number;
}

/**
 * Count words due for review today (FSRS scheduling).
 * Only counts words that actually have at least one question.
 * Optionally filters by word level.
 */
export async function countDueWords(env: Env, userId: number, level?: number): Promise<number> {
  const levelFilter = level ? ` AND w.level = ?` : '';
  const params: unknown[] = level ? [userId, level] : [userId];
  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1${levelFilter}
      AND s.card_state != 0
      AND s.next_review_date <= ${NOW_ISO}
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    `,
    params
  );
  return row?.cnt ?? 0;
}

/**
 * Count due words grouped by level (for level selection menu).
 */
export async function countDueWordsByLevel(env: Env, userId: number): Promise<{ level: number; count: number }[]> {
  const rows = await queryAll<{ level: number; cnt: number }>(
    env,
    `
    SELECT w.level, COUNT(*) as cnt
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1
      AND w.level BETWEEN 1 AND 4
      AND s.card_state != 0
      AND s.next_review_date <= ${NOW_ISO}
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    GROUP BY w.level
    ORDER BY w.level ASC
    `,
    [userId]
  );
  return rows.map(r => ({ level: r.level, count: r.cnt }));
}

/**
 * Count new words available (never seen by user) that have at least one question.
 */
export async function countNewWords(env: Env, userId: number, level?: number): Promise<number> {
  const levelFilter = level ? ` AND w.level = ?` : '';
  const params: unknown[] = level ? [level, userId] : [userId];
  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM words w
    WHERE w.is_active = 1${levelFilter}
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s
        WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    `,
    params
  );
  return row?.cnt ?? 0;
}

/**
 * Count new words by each level (for level selection menu).
 */
export async function countNewWordsByLevel(env: Env, userId: number): Promise<{ level: number; count: number }[]> {
  const rows = await queryAll<{ level: number; cnt: number }>(
    env,
    `
    SELECT w.level, COUNT(*) as cnt
    FROM words w
    WHERE w.is_active = 1
      AND w.level BETWEEN 1 AND 4
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s
        WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    GROUP BY w.level
    ORDER BY w.level ASC
    `,
    [userId]
  );
  return rows.map(r => ({ level: r.level, count: r.cnt }));
}

/**
 * Pick the next word due for review (only words the user has already seen).
 * Priority: most overdue first (or book order when `order` is "book").
 * Only words with at least one question. Optionally filters by word level.
 */
export async function pickNextReviewWord(
  env: Env,
  userId: number,
  level?: number,
  order: "due" | "book" = "due"
): Promise<DbWord | null> {
  const levelFilter = level ? ` AND w.level = ?` : '';
  const params: unknown[] = level ? [userId, level] : [userId];
  // "due": most overdue first (best for memory). "book": the word's position in
  // the book (order_index), so the learner reviews lesson by lesson like new words.
  // A word rated "Again" becomes due immediately; in book order it would come
  // straight back, so words reviewed in the last hour go to the end of the queue
  // (the "due" order gets this for free since their next_review_date is newest).
  const orderSql = order === "book"
    ? `CASE WHEN s.last_reviewed_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour') THEN 1 ELSE 0 END ASC,
       w.order_index ASC, w.id ASC`
    : `s.next_review_date ASC, w.order_index ASC`;
  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index,
           s.question_stage
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1${levelFilter}
      AND s.card_state != 0
      AND s.next_review_date <= ${NOW_ISO}
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    ORDER BY ${orderSql}
    LIMIT 1
    `,
    params
  );
  return row ?? null;
}

/**
 * Pick the next new word for the user to learn, in book order (order_index).
 * Used by the "book order" and per-level new-word modes. Picking is purely
 * sequential so it stays consistent with peekNextNewWord (no homograph-skip),
 * which avoids silent lesson jumps / bounce-backs at lesson boundaries.
 * Optionally filters by level.
 */
export async function pickNextNewWord(env: Env, userId: number, level?: number): Promise<DbWord | null> {
  const levelFilter = level ? ` AND w.level = ?` : '';
  const params: unknown[] = level ? [level, userId] : [userId];
  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index
    FROM words w
    WHERE w.is_active = 1${levelFilter}
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s
        WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    ORDER BY w.order_index ASC, w.id ASC
    LIMIT 1
    `,
    params
  );
  return row ?? null;
}

/**
 * Get or create the user's FSRS state for a word.
 */
export async function getOrCreateUserWordState(
  env: Env,
  userId: number,
  wordId: number
): Promise<UserWordState> {
  let state = await queryOne<UserWordState>(
    env,
    `SELECT * FROM user_words_sm2 WHERE user_id = ? AND word_id = ?`,
    [userId, wordId]
  );

  if (state) return state;

  const nowIso = new Date().toISOString();

  try {
    await execute(
      env,
      `
      INSERT INTO user_words_sm2
        (user_id, word_id, interval_days, repetitions, ease_factor, next_review_date,
         question_stage, stability, difficulty, card_state, lapses, reps, created_at)
      VALUES (?, ?, 0, 0, 2.5, ?, 1, 0, 0, 0, 0, 0, ?)
      `,
      [userId, wordId, nowIso, nowIso]
    );
  } catch (e) {
    console.warn("Race condition caught in getOrCreateUserWordState (duplicate insert avoided).");
  }

  state = await queryOne<UserWordState>(
    env,
    `SELECT * FROM user_words_sm2 WHERE user_id = ? AND word_id = ?`,
    [userId, wordId]
  );

  if (!state) throw new Error("Failed to create user_words_sm2 state");
  return state;
}

function addDaysToIso(iso: string, days: number): string {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

/**
 * Prepare the DB statements to update a card's FSRS state after a review.
 */
export async function prepareUpdateFsrs(
  env: Env,
  userId: number,
  wordId: number,
  rating: Rating,
  guard?: SqlGuard
): Promise<D1PreparedStatement[]> {
  let state = await queryOne<UserWordState>(
    env,
    `SELECT * FROM user_words_sm2 WHERE user_id = ? AND word_id = ?`,
    [userId, wordId]
  );

  if (!state) {
    state = await getOrCreateUserWordState(env, userId, wordId);
  }

  const now = new Date();
  const nowIso = now.toISOString();

  // Build FSRS card from DB state
  const card: FsrsCard = {
    stability: state.stability || 0,
    difficulty: state.difficulty || 0,
    state: (state.card_state || 0) as CardState,
    lastReview: state.last_reviewed_at,
    reps: state.reps || 0,
    lapses: state.lapses || 0,
  };

  // Run FSRS scheduling
  const result = schedule(card, rating, now);

  // Lapses (Again) become due again immediately (same day) so the user can
  // relearn them within the session; successful ratings are scheduled forward.
  const nextReviewIso = rating === Rating.Again
    ? nowIso
    : addDaysToIso(nowIso, result.interval);

  // Update question stage based on rating (preserve stage system for question variety)
  let newStage = state.question_stage || 1;
  let newCorrectStreak = state.correct_streak || 0;

  if (rating === Rating.Again) {
    newStage = Math.max(1, newStage - 2);
    newCorrectStreak = 0;
  } else if (rating === Rating.Hard) {
    newStage = Math.max(1, newStage - 1);
    newCorrectStreak = 0;
  } else {
    newCorrectStreak += 1;
    if (rating === Rating.Easy && newStage < 5) {
      newStage = Math.min(5, newStage + 2);
    } else if (newStage < 5) {
      newStage += 1;
    }
  }

  const stmt = prepare(
    env,
    `
    UPDATE user_words_sm2
    SET interval_days = ?,
        repetitions = ?,
        ease_factor = ?,
        next_review_date = ?,
        last_reviewed_at = ?,
        correct_streak = ?,
        question_stage = ?,
        stability = ?,
        difficulty = ?,
        card_state = ?,
        lapses = ?,
        reps = ?,
        updated_at = ?
    WHERE id = ?${guard ? ` AND ${guard.sql}` : ""}
    `,
    [
      result.interval,
      result.reps,
      2.5, // keep ease_factor for legacy compat (not used by FSRS)
      nextReviewIso,
      nowIso,
      newCorrectStreak,
      newStage,
      result.stability,
      result.difficulty,
      result.state,
      result.lapses,
      result.reps,
      nowIso,
      state.id,
      ...(guard ? guard.params : [])
    ]
  );

  return [stmt];
}

/**
 * Mark a word as ignored (remove from review cycle).
 */
export async function markWordAsIgnored(env: Env, userId: number, wordId: number): Promise<void> {
  const now = new Date().toISOString();
  const row = await queryOne<{ id: number }>(
    env,
    "SELECT id FROM user_words_sm2 WHERE user_id = ? AND word_id = ?",
    [userId, wordId]
  );

  if (row) {
    await execute(
      env,
      "UPDATE user_words_sm2 SET ignored = 1, updated_at = ? WHERE id = ?",
      [now, row.id]
    );
  } else {
    await execute(
      env,
      `
      INSERT INTO user_words_sm2
        (user_id, word_id, interval_days, repetitions, ease_factor, next_review_date,
         question_stage, ignored, stability, difficulty, card_state, lapses, reps, created_at)
      VALUES (?, ?, 0, 0, 2.5, ?, 1, 1, 0, 0, 0, 0, 0, ?)
      `,
      [userId, wordId, now, now]
    );
  }
}

/**
 * Get review stats for a user in the last N hours.
 */
export async function getReviewStats(env: Env, userId: number, hours: number = 24): Promise<ReviewStats> {
  const row = await queryOne<{ correct: number; incorrect: number; total: number }>(
    env,
    `
    SELECT
      COALESCE(SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END), 0) as correct,
      COALESCE(SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END), 0) as incorrect,
      COUNT(*) as total
    FROM user_word_question_history
    WHERE user_id = ?
      AND context = 'leitner'
      AND answered_at IS NOT NULL
      AND datetime(answered_at) >= datetime('now', '-${hours} hours')
    `,
    [userId]
  );
  return row ?? { correct: 0, incorrect: 0, total: 0 };
}

/**
 * Aggregate how all users FIRST answered a specific leitner question.
 * Uses first_is_correct (set once on the first answer, never overwritten on
 * re-show); "نمیدونم" counts as a first answer of 0 (incorrect).
 */
export async function getQuestionAnswerStats(
  env: Env,
  questionId: number
): Promise<ReviewStats> {
  const row = await queryOne<{ correct: number; incorrect: number; total: number }>(
    env,
    `
    SELECT
      COALESCE(SUM(CASE WHEN first_is_correct = 1 THEN 1 ELSE 0 END), 0) as correct,
      COALESCE(SUM(CASE WHEN first_is_correct = 0 THEN 1 ELSE 0 END), 0) as incorrect,
      COUNT(first_is_correct) as total
    FROM user_word_question_history
    WHERE question_id = ?
      AND context = 'leitner'
      AND first_is_correct IS NOT NULL
    `,
    [questionId]
  );
  return row ?? { correct: 0, incorrect: 0, total: 0 };
}

/**
 * Read a word's question_stage WITHOUT creating a state row.
 * Returns 1 (default) if the user has no state for this word yet.
 * This is important so that merely *showing* a new-word question does not
 * create a half-initialized row that would orphan the word.
 */
export async function getWordStage(env: Env, userId: number, wordId: number): Promise<number> {
  const row = await queryOne<{ question_stage: number }>(
    env,
    `SELECT question_stage FROM user_words_sm2 WHERE user_id = ? AND word_id = ?`,
    [userId, wordId]
  );
  return row?.question_stage || 1;
}

/**
 * Count "leech" words: words the user has failed (lapsed) at least
 * LEITNER_LEECH_THRESHOLD times. These are the hardest words.
 */
export async function countLeechWords(env: Env, userId: number): Promise<number> {
  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1
      AND s.lapses >= ?
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    `,
    [userId, LEITNER_LEECH_THRESHOLD]
  );
  return row?.cnt ?? 0;
}

/**
 * Pick the next leech word to practice. Rotates by least-recently-reviewed
 * so the user cycles through all their hard words rather than getting stuck.
 */
export async function pickNextLeechWord(env: Env, userId: number): Promise<DbWord | null> {
  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index,
           s.question_stage
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1
      AND s.lapses >= ?
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    ORDER BY (s.last_reviewed_at IS NULL) DESC, s.last_reviewed_at ASC, w.order_index ASC
    LIMIT 1
    `,
    [userId, LEITNER_LEECH_THRESHOLD]
  );
  return row ?? null;
}

/**
 * Remove a word from the "hard words" list by resetting its lapse counter.
 * The word stays in the normal review cycle (it just isn't a leech anymore).
 */
export async function clearLeech(env: Env, userId: number, wordId: number): Promise<void> {
  const now = new Date().toISOString();
  await execute(
    env,
    `UPDATE user_words_sm2 SET lapses = 0, updated_at = ? WHERE user_id = ? AND word_id = ?`,
    [now, userId, wordId]
  );
}

/**
 * Get distinct lessons that still have unlearned words for a user.
 * Returns lesson_id (MIN word id, stable identifier), lesson name (trimmed),
 * word count, and min order_index for sorting.
 * Words must have at least one question (same pattern as pickNextNewWord).
 * Null/empty lessons are sorted last per requirement 4.10.
 * Uses NULLIF(TRIM(...), '') to unify NULL and empty/whitespace-only into a single group.
 */
export async function getUnlearnedLessons(
  env: Env,
  userId: number,
  level?: number
): Promise<{ lesson_id: number; lesson_name: string | null; word_count: number; min_order: number }[]> {
  const levelFilter = level ? ` AND w.level = ?` : '';
  const params: unknown[] = level ? [level, userId] : [userId];

  const rows = await queryAll<{ lesson_id: number; lesson_name: string | null; word_count: number; min_order: number }>(
    env,
    `
    SELECT MIN(w.id) AS lesson_id,
           NULLIF(TRIM(w.lesson_name), '') AS lesson_name,
           COUNT(*) AS word_count,
           MIN(w.order_index) AS min_order
    FROM words w
    WHERE w.is_active = 1${levelFilter}
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    GROUP BY NULLIF(TRIM(w.lesson_name), '')
    ORDER BY
      CASE WHEN NULLIF(TRIM(w.lesson_name), '') IS NULL THEN 1 ELSE 0 END,
      min_order ASC
    `,
    params
  );

  return rows;
}

/**
 * Resolve a lesson name from a stable lesson_id (MIN word id for that lesson group).
 * This is a fast primary-key lookup — no aggregation needed.
 * Returns the raw lesson_name (caller should trimLessonName for display/comparison).
 */
export async function getLessonNameById(
  env: Env,
  lessonId: number
): Promise<string | null> {
  const row = await queryOne<{ lesson_name: string | null }>(
    env,
    `SELECT lesson_name FROM words WHERE id = ?`,
    [lessonId]
  );
  return row?.lesson_name ?? null;
}

/**
 * Count new words (never seen by user) filtered by lesson name (trimmed comparison).
 * Used to validate a lesson has words before starting lesson-filtered learning.
 * If lessonName is null, matches words where TRIM(lesson_name) IS NULL or empty.
 */
export async function countNewWordsByLesson(
  env: Env,
  userId: number,
  lessonName: string | null
): Promise<number> {
  if (lessonName === null) {
    const row = await queryOne<{ cnt: number }>(
      env,
      `
      SELECT COUNT(*) as cnt
      FROM words w
      WHERE w.is_active = 1
        AND (TRIM(w.lesson_name) IS NULL OR TRIM(w.lesson_name) = '')
        AND NOT EXISTS (
          SELECT 1 FROM user_words_sm2 s
          WHERE s.user_id = ? AND s.word_id = w.id
        )
        AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
      `,
      [userId]
    );
    return row?.cnt ?? 0;
  }

  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM words w
    WHERE w.is_active = 1
      AND TRIM(w.lesson_name) = ?
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s
        WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    `,
    [lessonName.trim(), userId]
  );
  return row?.cnt ?? 0;
}



/**
 * Pick a random unlearned new word within a lesson (trimmed comparison).
 * Randomizing within the lesson naturally spreads out look-alike words so we no
 * longer need a homograph-skip step. The candidate set is just one lesson's
 * unlearned words (small), so ORDER BY RANDOM() is cheap; the WHERE filter still
 * uses the (is_active, order_index) index.
 * If lessonName is null, picks words where TRIM(lesson_name) IS NULL or empty.
 */
export async function pickNextNewWordByLesson(
  env: Env,
  userId: number,
  lessonName: string | null
): Promise<DbWord | null> {
  let lessonFilter: string;
  const params: unknown[] = [];

  if (lessonName === null) {
    lessonFilter = ' AND (TRIM(w.lesson_name) IS NULL OR TRIM(w.lesson_name) = \'\')';
  } else {
    lessonFilter = ' AND TRIM(w.lesson_name) = ?';
    params.push(lessonName.trim());
  }

  params.push(userId);

  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index
    FROM words w
    WHERE w.is_active = 1${lessonFilter}
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s
        WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    ORDER BY RANDOM()
    LIMIT 1
    `,
    params
  );
  return row ?? null;
}

/**
 * Peek at the next new word without side effects (no homograph-skipping, no history lookup).
 * Used for lesson transition detection.
 * 
 * @param level - optional: filter by word level
 * @param lessonName - undefined = no filter; null = words with no lesson; string = specific lesson
 */
export async function peekNextNewWord(
  env: Env,
  userId: number,
  level?: number,
  lessonName?: string | null
): Promise<DbWord | null> {
  let levelFilter = '';
  let lessonFilter = '';
  const params: unknown[] = [];

  if (level !== undefined) {
    levelFilter = ' AND w.level = ?';
    params.push(level);
  }

  if (lessonName === null) {
    lessonFilter = ' AND (TRIM(w.lesson_name) IS NULL OR TRIM(w.lesson_name) = \'\')';
  } else if (lessonName !== undefined) {
    lessonFilter = ' AND TRIM(w.lesson_name) = ?';
    params.push(lessonName.trim());
  }

  params.push(userId);

  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index
    FROM words w
    WHERE w.is_active = 1${levelFilter}${lessonFilter}
      AND NOT EXISTS (
        SELECT 1 FROM user_words_sm2 s WHERE s.user_id = ? AND s.word_id = w.id
      )
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)
    ORDER BY w.order_index ASC, w.id ASC
    LIMIT 1
    `,
    params
  );
  return row ?? null;
}

// --- Review by lesson ---

/**
 * SQL fragment + params that restrict `w` to one lesson (trimmed comparison).
 * null matches words whose lesson_name is NULL or empty/whitespace-only.
 */
function lessonFilterSql(lessonName: string | null): { sql: string; params: unknown[] } {
  if (lessonName === null) {
    return { sql: ` AND (TRIM(w.lesson_name) IS NULL OR TRIM(w.lesson_name) = '')`, params: [] };
  }
  return { sql: ` AND TRIM(w.lesson_name) = ?`, params: [lessonName.trim()] };
}

/** WHERE body shared by every "due for review" query (alias s = state row, w = word). */
const DUE_WHERE = `
      s.user_id = ?
      AND s.ignored = 0
      AND w.is_active = 1
      AND s.card_state != 0
      AND s.next_review_date <= ${NOW_ISO}
      AND EXISTS (SELECT 1 FROM word_questions q WHERE q.word_id = w.id)`;

/**
 * Lessons that have at least one word due for review right now, in book order
 * (words with no lesson last). lesson_id is the MIN word id of the group's due
 * words — a stable handle that getLessonNameById resolves back to the name.
 */
export async function getDueLessons(
  env: Env,
  userId: number
): Promise<{ lesson_id: number; lesson_name: string | null; word_count: number; min_order: number }[]> {
  return await queryAll<{ lesson_id: number; lesson_name: string | null; word_count: number; min_order: number }>(
    env,
    `
    SELECT MIN(w.id) AS lesson_id,
           NULLIF(TRIM(w.lesson_name), '') AS lesson_name,
           COUNT(*) AS word_count,
           MIN(w.order_index) AS min_order
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE ${DUE_WHERE}
    GROUP BY NULLIF(TRIM(w.lesson_name), '')
    ORDER BY
      CASE WHEN NULLIF(TRIM(w.lesson_name), '') IS NULL THEN 1 ELSE 0 END,
      min_order ASC
    `,
    [userId]
  );
}

/** Count words of one lesson that are due for review right now. */
export async function countDueWordsByLesson(
  env: Env,
  userId: number,
  lessonName: string | null
): Promise<number> {
  const f = lessonFilterSql(lessonName);
  const row = await queryOne<{ cnt: number }>(
    env,
    `
    SELECT COUNT(*) as cnt
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE ${DUE_WHERE}${f.sql}
    `,
    [userId, ...f.params]
  );
  return row?.cnt ?? 0;
}

/** Pick the next due word within one lesson, most overdue first. */
export async function pickNextReviewWordByLesson(
  env: Env,
  userId: number,
  lessonName: string | null
): Promise<DbWord | null> {
  const f = lessonFilterSql(lessonName);
  const row = await queryOne<DbWord>(
    env,
    `
    SELECT w.id, w.english, w.persian, w.level, w.lesson_name, w.synonyms, w.antonyms, w.order_index,
           s.question_stage
    FROM user_words_sm2 s
    JOIN words w ON w.id = s.word_id
    WHERE ${DUE_WHERE}${f.sql}
    ORDER BY s.next_review_date ASC, w.order_index ASC
    LIMIT 1
    `,
    [userId, ...f.params]
  );
  return row ?? null;
}
